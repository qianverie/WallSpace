'use strict';
/* WALL／SCAPE — renderer.
   One fixed 16:9 stage; WINDOW is a uniform scale of FULLSCREEN.
   Every click produces an immediate press + ink response and a text receipt. */

const $ = s => document.querySelector(s);
const api = window.wsp;
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n, l = 3) => String(n).padStart(l, '0');
const ratioOf = (w, h) => {
  if (!w || !h) return null;
  const r = w / h;
  return r >= 2 ? 'ultrawide' : r >= 1.68 ? '16:9' : r >= 1.54 ? '16:10' : r >= 1.2 ? '4:3' : r >= .9 ? '1:1' : 'portrait';
};

/* ---------------- i18n ---------------- */
const I18N = {
  zh: {
    previewDisplay: '预览屏', nextDisplay: '切换预览屏', disconnected: '目标已断开，请重新选择',
    confirmDisplays: '正在确认显示器', measuringSource: '正在读取原图尺寸', measureFailed: '无法读取原图尺寸',
    continueRecovery: '继续恢复', finishRecovery: '保留当前桌面并结束恢复', archiveDamaged: '归档损坏日志并解锁',
    pendingDesktop: '桌面恢复未完成，已暂停应用', damagedDesktop: '桌面恢复日志损坏，已暂停应用',
    finishExplanation: '结束后会归档这份恢复记录，各屏幕将保留当前壁纸。',
    backupReady: '已备份损坏日志。', backupNeeded: '损坏日志仍需备份。', archiveExplanation: '只有成功备份并归档后，才能重新应用壁纸。',
    finishedRecovery: '已保留当前桌面并结束恢复', rollbackComplete: '已恢复原桌面', rollbackPartial: '尚未确认完整恢复',
    screenRestored: '已恢复原壁纸', screenOriginal: '已是原壁纸，无需恢复', screenExternal: '已保留外部修改', screenUnverified: '恢复结果未确认',
    lockSaveFailed: '锁屏设置保存失败', undoSaveFailed: '桌面撤销记录保存失败',
    exportFramed: '导出当前构图', historyWriteFailed: '壁纸已应用，历史记录保存失败',
    searchLoading: '正在搜索…', searchEmpty: '没有匹配结果', clearSize: '清除尺寸筛选，查看 {n} 张', allFailed: '全部图源均失败',
    plannerFallback: 'AI 规划失败，已使用关键词搜索', pauseAuto: '暂停自动加载', resumeAuto: '继续自动加载',
    previewLoading: '正在载入预览…', searchTimeout: '搜索超时', searchCooldown: '图源限流',
    shortEdge: '短边 px', similar: '找相似壁纸', similarVisual: '配色与明暗布局相近', similarTags: '共同标签', similarLoading: '正在查找相似壁纸…', similarEmpty: '暂无强相关推荐', similarCharacter: '同为{0}', similarArtist: '同一作者 · {0}', similarSeries: '同一作品系列 · {0}', similarTopic: '同为{0}',
    scopeAll: '全部', scopeSaved: '收藏', scopeHistory: '历史',
    animeOnHint: '已开启 · 显示动漫、二次元与插画', animeOffHint: '已关闭 · 真实摄影 / 实拍，排除动漫与 CG 插画', genreAll: '全部题材', genreAnime: '动漫 / 二次元', genreLandscape: '风景', genrePeople: '人物', genreAnimals: '动物',
    genreArchitecture: '城市建筑', genreSpace: '太空', genreAbstract: '抽象极简', genreLabel: '题材',
    toneAny: '全部', toneWarm: '暖', toneCool: '冷', toneGreen: '绿', toneMono: '单色', toneNeutral: '中性',
    ratioAny: '全部', searchPlaceholder: '搜索壁纸', recentSearches: '最近搜索',
    clearSearchHistory: '清空历史',
    refresh: '刷新', settings: '设置', backToTop: '回顶部',
    sortLabel: '排序', sortDefault: '推荐', sortPopular: '热门', sortNewest: '最新',
    popularityFavorites: '收藏', popularityViews: '浏览',
    engineBad: '壁纸引擎不可用', display: '显示器', images: '张图片',
    close: '关闭', save: '收藏', savedOn: '已收藏 ◆', saveImageAs: '导出原图', sourceLink: '来源 ↗',
    renameFavorite: '重命名', favoriteNameHint: '留空可恢复原名', cancelRename: '取消', confirmRename: '保存名称',
    favoriteNameSaved: '收藏名称已保存', favoriteNameInvalid: '名称最多 60 字，须包含文字或数字',
    favoriteNameMissing: '这张壁纸已取消收藏',
    motionLibrary: '动态壁纸', motionFeatured: '精选壁纸', motionLocal: '本地视频', motionImport: '导入视频', motionSearch: '搜索精选壁纸',
    motionSearchAction: '搜索', motionStop: '停止播放', motionEmptyLocal: '导入 MP4 或 WebM 开始预览',
    motionEmptyFeatured: '没有匹配的精选壁纸', motionLoading: '正在读取壁纸…', motionStarting: '正在准备视频…',
    motionPlaying: '正在播放', motionPaused: '全屏时已暂停', motionReconnecting: '等待显示器或桌面恢复',
    motionPreviewFailed: '无法预览此视频',
    lockScreen: '锁屏', on: '开', off: '关', monitor: '显示器', allDisplays: '全部', oneDisplay: '1 台显示器',
    apply: '应用到桌面',
    applyLockScreen: '应用到锁屏', lockApplied: '锁屏壁纸已应用',
    modeFill: '覆盖', modeStretch: '拉伸', modeFit: '适应', modeTile: '平铺', modeCenter: '居中', modeSpan: '跨屏',
    noteFill: '覆盖 · 等比裁切填满', noteStretch: '拉伸 · 铺满不保比例', noteFit: '适应 · 等比完整显示',
    noteTile: '平铺 · 原尺寸重复', noteCenter: '居中 · 原尺寸居中', noteSpan: '跨屏 · 延伸过所有屏幕',
    nothing: '这一版没有内容', noCharacterMatch: '未找到同时匹配角色和作品的壁纸', imageUnavailable: '图片不可用', bootFailed: '启动失败',
    preparingWallpaper: '正在准备壁纸', downloadingWallpaper: '正在下载原图',
    applying: '正在应用到桌面', applied: '已应用到桌面', applyFailed: '应用失败',
    imageNetworkError: '连接原图服务器失败，请稍后重试，或打开「来源」检查原图',
    desktopChanged: '应用前检测到壁纸设置或显示器布局变化，请核对目标屏幕后重试',
    filtersCleared: '筛选已清空', savedToast: '已收藏', removed: '已取消收藏',
    refreshing: '正在刷新图源', indexed: '张图已入索引', searchUnavailable: '部分在线图源暂不可用', usingCache: '使用缓存',
    imageSaved: '图片已保存', cancelled: '已取消', saveFailed: '保存失败', savingImage: '正在保存图片',
    saveFraming: '保存构图', resetFraming: '重置构图', framingSaved: '已保存此图构图', framingReset: '已恢复默认构图',
    framingControls: 'Ctrl＋滚轮缩放 · 拖动移动 · 滚轮翻阅',
    undoWallpaper: '撤销上次应用', wallpaperUndone: '已恢复上次桌面壁纸',
    desktopProfileNote: '保存每块屏幕当前的壁纸。相同的屏幕布局重新连接时会恢复。',
    characterActive: '本次搜索使用角色插画', characterSwitch: '切换到角色插画', characterPhoto: '这是角色名称，当前筛选为摄影', characterPending: '角色待确认，请补充作品和完整角色名', characterEmpty: '暂无安全匹配', characterUnavailable: '角色图源暂不可达',
    librarySync: '收藏与历史', exportBackup: '导出备份', importBackup: '从备份合并', importLegacy: '导入旧版目录', confirmMerge: '确认合并', cancelMerge: '取消', added: '新增', duplicate: '重复', conflict: '冲突', missing: '缺图', overLimit: '超限', unidentified: '构图归属不明', historyCount: '条历史', backupExported: '已导出备份', backupImported: '已导入备份', backupFramings: '项构图', backupProfiles: '套方案', backupFavorites: '张收藏', backupUnmatched: '部分方案需匹配的屏幕布局', backupInvalid: '备份格式无效或文件已损坏', backupTooLarge: '备份超过大小上限', backupImageMissing: '部分原图找不到，请恢复原文件后再导出', backupImageUnsupported: '部分原图格式不受支持', backupStorageFailed: '无法保存全部构图，本机存储空间不足或不可用', backupError: '无法读写备份文件', backupNote: '包含收藏、使用历史、构图和显示器方案。合并前可预览差异。',
    saveDesktopProfile: '保存显示器方案', restoreDesktopProfile: '恢复显示器方案',
    desktopProfileSaved: '已保存当前屏幕方案', desktopProfileRestored: '已恢复屏幕方案',
    allDisplaysToast: '全部显示器',
    noSourceLink: '没有来源链接', nothingChanged: '没有改动', credentialsSaved: '凭据已保存在本机',
    localFolderAdded: '本地文件夹已添加', cacheCleared: '缓存已清理', cacheClearFailed: '缓存清理失败',
    autoStartOn: '开机自启已开', autoStartOff: '开机自启已关', localFolderNone: '没有本地文件夹',
    ratingTitle: 'Wallhaven 内容分级', ratingSfw: '全年龄', ratingSketchy: '敏感', ratingNsfw: '成人',
    ratingHint: '可多选。成人内容需要 Wallhaven API Key。其他图源沿用各自的分级规则。',
    ratingSave: '保存分级与 Key', ratingSaved: '已保存到本机', ratingNeedsKey: '分级已保存。填写有效 Key 后可请求成人内容。',
    ratingStoredKey: 'Key 已保存 · 输入新 Key 可替换', ratingDirty: '有未保存的更改', ratingWriteFailed: '保存失败，请检查本地数据目录是否可写。', ratingDenied: 'Wallhaven 拒绝了请求，请检查已保存的 Key。',
    onlineSources: '在线图源', credentialsTitle: '凭据',
    credNote: '填入新 Key 可启用或更新对应图源。留空保留已保存的 Key。',
    localLibrary: '本地图库', desktop: '桌面', language: '语言', keyboard: '键盘',
    addLocalFolder: '添加本地文件夹', saveCredentials: '保存凭据', autoStart: '开机自启',
    windowMode: '显示模式', immersive: '全屏', window: '窗口', clearCache: '清理缓存',
    checking: '检测中', available: '可用', blocked: '受限', notConnected: '未连接',
    keyShow: '显示 / 隐藏', keyMode: '窗口 / 全屏', keyStep: '上一张 / 下一张',
    keyFav: '收藏当前', keySearch: '搜索', keyClear: '清空筛选', keyExport: '导出原图', keyEsc: '收起 / 隐藏',
    keySuggest: '搜索联想 / 采纳',
    unsplashKey: 'UNSPLASH 访问密钥', pexelsKey: 'PEXELS API 密钥',
    moreWallhaven: '更多壁纸', loadingMore: '正在找图…', retryMore: '重试加载',
    waitingForImages: '正在寻找符合筛选的壁纸…', loadingPaused: '连接不稳定，自动续页已暂停，可点「重试加载」',
    cacheLabel: '缓存', files: '个文件', lockAvailable: '锁屏壁纸 / 可用', lockBlocked: '锁屏 / 受限',
    okLabel: '成功', failedLabel: '失败',
    opened: '已展开', closed: '已关闭', settingsOpened: '设置已打开', settingsClosed: '设置已关闭',
    modeWindow: '已切到窗口', modeFullscreen: '已切到全屏', nextItem: '下一张', prevItem: '上一张',
    unknownSize: '尺寸未标注', hideWindow: '隐藏', clearFiltersAction: '清空 ×',
    detailPureHint: '按住空格纯净预览 · 0 复位构图', framingHudZoom: '缩放',
    aiSearchToggle: '✦ AI 全网', aiSearchPlaceholder: '描述想要的画面、风格或色调，回车 AI 全网搜壁纸…',
    cancelAi: '取消搜索', aiPartialFailure: '部分图源未响应', aiSearchFailed: '图源暂不可用，请稍后重试', aiStopped: '已取消搜索',
    readDisplay: '正在检查显示器', composeWallpaper: '正在生成桌面构图', applyLock: '正在写入锁屏', retryApply: '重试应用',
    imageMissing: '找不到原图，请检查本地文件位置', imageDecode: '无法读取原图，请检查文件或来源', imageRejected: '图源拒绝访问或未返回有效原图，请检查来源', composeFailed: '无法生成构图，请调整缩放或换一张图后重试', writeFailed: 'Windows 未能写入壁纸，请检查显示器和系统壁纸设置后重试', displayFailed: '无法读取桌面状态，请检查 Windows 壁纸设置后重试', lockFailed: 'Windows 未能更新锁屏，请检查个性化设置后重试',
    aiExitResults: '退出 AI 结果 ×', aiSearching: 'AI 正在全网搜图…', aiNoResults: '全网未找到匹配的高清壁纸',
    aiSearchTitle: 'AI 全网搜索', aiSearchNote: '支持任意 OpenAI 兼容接口（DeepSeek / 硅基流动 / OpenRouter / 中转站）或 Google Gemini API，凭据仅保存在本机。',
    aiBaseUrlPh: 'API BASE URL（留空使用官方默认，如 https://api.deepseek.com/v1）',
    aiModelPh: 'MODEL（如 deepseek-chat / gpt-4o-mini / gemini-2.5-flash）',
    aiApiKeyPh: 'AI API KEY', serperKeyPh: 'SERPER API KEY（Google 全网搜图，可选）', braveKeyPh: 'BRAVE SEARCH API KEY（可选）',
    saveAiConfig: '保存 AI 配置', testAiConnection: '测试 AI 连接',
    aiSaved: 'AI 配置已保存在本机', aiTesting: '正在测试 AI 连接…',
    aiTestOk: '连接成功', aiTestFailed: '连接失败', aiFallbackTag: '免 Key 全网聚合', aiModeOn: '已开启 AI 全网搜图', aiModeOff: '已切回常规搜索'
  },
  en: {
    previewDisplay: 'Preview display', nextDisplay: 'Switch preview display', disconnected: 'Target disconnected. Select a target.',
    confirmDisplays: 'Confirming displays', measuringSource: 'Reading original image dimensions', measureFailed: 'Could not read original image dimensions',
    continueRecovery: 'Continue recovery', finishRecovery: 'Keep current desktop and end recovery', archiveDamaged: 'Archive damaged log and unlock',
    pendingDesktop: 'Desktop recovery pending. Wallpaper changes paused.', damagedDesktop: 'Desktop recovery log damaged. Wallpaper changes paused.',
    finishExplanation: 'Ending recovery archives this record and keeps the current wallpaper on each display.',
    backupReady: 'The damaged log has a backup.', backupNeeded: 'The damaged log still needs a backup.', archiveExplanation: 'Wallpaper changes resume once the log is backed up and archived.',
    finishedRecovery: 'Current desktop kept. Recovery ended.', rollbackComplete: 'Original desktop restored', rollbackPartial: 'Full desktop restoration unconfirmed',
    screenRestored: 'Original wallpaper restored', screenOriginal: 'Already on original wallpaper', screenExternal: 'External change preserved', screenUnverified: 'Recovery unverified',
    lockSaveFailed: 'Lock screen settings could not be saved.', undoSaveFailed: 'Desktop undo record could not be saved.',
    exportFramed: 'Export current frame', historyWriteFailed: 'Wallpaper applied. History could not be saved.',
    searchLoading: 'Searching…', searchEmpty: 'No matching results', clearSize: 'Clear size filters to see {n} images', allFailed: 'All sources failed',
    plannerFallback: 'AI planning failed. Using keyword search.', pauseAuto: 'Pause auto-load', resumeAuto: 'Resume auto-load',
    previewLoading: 'Loading preview…', searchTimeout: 'Search timed out', searchCooldown: 'Source rate limit',
    shortEdge: 'Short edge · px', similar: 'Find similar wallpapers', similarVisual: 'Similar palette and light pattern', similarTags: 'Shared tags', similarLoading: 'Finding similar wallpapers…', similarEmpty: 'No strong matches found', similarCharacter: 'Same character · {0}', similarArtist: 'Same creator · {0}', similarSeries: 'Same series · {0}', similarTopic: 'Shared subject · {0}',
    scopeAll: 'ALL', scopeSaved: 'SAVED', scopeHistory: 'HISTORY',
    animeOnHint: 'On · Anime, manga and illustration', animeOffHint: 'Off · Real photography, excluding anime, illustrations and CGI', genreAll: 'ALL THEMES', genreAnime: 'ANIME', genreLandscape: 'LANDSCAPE', genrePeople: 'PEOPLE', genreAnimals: 'ANIMALS',
    genreArchitecture: 'ARCHITECTURE', genreSpace: 'SPACE', genreAbstract: 'ABSTRACT', genreLabel: 'Themes',
    toneAny: 'ANY', toneWarm: 'WARM', toneCool: 'COOL', toneGreen: 'GREEN', toneMono: 'MONO', toneNeutral: 'NEUTRAL',
    ratioAny: 'ANY', searchPlaceholder: 'SEARCH THE COLLECTION', recentSearches: 'Recent searches',
    clearSearchHistory: 'Clear history',
    refresh: 'REFRESH', settings: 'SETTINGS', backToTop: 'BACK TO TOP',
    sortLabel: 'SORT', sortDefault: 'RECOMMENDED', sortPopular: 'POPULAR', sortNewest: 'NEWEST',
    popularityFavorites: 'SAVES', popularityViews: 'VIEWS',
    engineBad: 'WALLPAPER ENGINE UNAVAILABLE', display: 'DISPLAY', images: 'IMAGES',
    close: 'CLOSE', save: 'SAVE', savedOn: 'SAVED ◆', saveImageAs: 'SAVE IMAGE AS', sourceLink: 'SOURCE ↗',
    renameFavorite: 'RENAME', favoriteNameHint: 'Leave blank to restore the original title.', cancelRename: 'Cancel', confirmRename: 'Save name',
    favoriteNameSaved: 'FAVORITE NAME SAVED', favoriteNameInvalid: 'Use up to 60 characters with at least one letter or number.',
    favoriteNameMissing: 'This wallpaper is no longer a favorite.',
    motionLibrary: 'MOTION', motionFeatured: 'Featured', motionLocal: 'Local videos', motionImport: 'Import videos', motionSearch: 'Search featured wallpapers',
    motionSearchAction: 'Search', motionStop: 'Stop playback', motionEmptyLocal: 'Import an MP4 or WebM video to preview it.',
    motionEmptyFeatured: 'No matching featured wallpapers.', motionLoading: 'Loading wallpapers…', motionStarting: 'Preparing video…',
    motionPlaying: 'Playing', motionPaused: 'Paused while fullscreen', motionReconnecting: 'Waiting for display or desktop',
    motionPreviewFailed: 'This video cannot be previewed.',
    lockScreen: 'LOCK SCREEN', on: 'ON', off: 'OFF', monitor: 'MONITOR', allDisplays: 'ALL', oneDisplay: '1 DISPLAY',
    apply: 'APPLY TO DESKTOP',
    applyLockScreen: 'APPLY TO LOCK SCREEN', lockApplied: 'LOCK SCREEN WALLPAPER APPLIED',
    modeFill: 'FILL', modeStretch: 'STRETCH', modeFit: 'FIT', modeTile: 'TILE', modeCenter: 'CENTER', modeSpan: 'SPAN',
    noteFill: 'Fill · crop to cover, keep ratio', noteStretch: 'Stretch · fill, ignore ratio', noteFit: 'Fit · show whole image',
    noteTile: 'Tile · repeat at original size', noteCenter: 'Center · original size', noteSpan: 'Span · extend across displays',
    nothing: 'NOTHING IN THIS EDITION', noCharacterMatch: 'No wallpaper matches both the character and the title', imageUnavailable: 'IMAGE UNAVAILABLE', bootFailed: 'BOOT FAILED',
    preparingWallpaper: 'PREPARING WALLPAPER', downloadingWallpaper: 'DOWNLOADING ORIGINAL',
    applying: 'APPLYING TO DESKTOP', applied: 'APPLIED TO DESKTOP', applyFailed: 'APPLY FAILED',
    imageNetworkError: 'Could not reach the original image server. Try again or open the source page.',
    desktopChanged: 'Wallpaper settings or the display layout changed before application. Check the target display and try again.',
    filtersCleared: 'FILTERS CLEARED', savedToast: 'SAVED', removed: 'REMOVED',
    refreshing: 'REFRESHING SOURCES', indexed: 'IMAGES INDEXED', searchUnavailable: 'SOME ONLINE SOURCES ARE UNAVAILABLE', usingCache: 'CACHED',
    imageSaved: 'IMAGE SAVED', cancelled: 'CANCELLED', saveFailed: 'SAVE FAILED', savingImage: 'SAVING IMAGE',
    saveFraming: 'SAVE FRAMING', resetFraming: 'RESET FRAMING', framingSaved: 'FRAMING SAVED FOR THIS IMAGE', framingReset: 'DEFAULT FRAMING RESTORED',
    framingControls: 'Ctrl + wheel to zoom · Drag to pan · Wheel to browse',
    undoWallpaper: 'UNDO LAST APPLY', wallpaperUndone: 'PREVIOUS DESKTOP WALLPAPER RESTORED',
    desktopProfileNote: 'Save the wallpaper on each display. Reconnecting the same layout restores it.',
    characterActive: 'Character art for this search', characterSwitch: 'Switch to character art', characterPhoto: 'Character name detected in photography mode', characterPending: 'Confirm the full character name and series', characterEmpty: 'No verified general-rated matches', characterUnavailable: 'Character sources temporarily unavailable',
    librarySync: 'Favorites and history', exportBackup: 'Export backup', importBackup: 'Merge backup', importLegacy: 'Import older installation', confirmMerge: 'Confirm merge', cancelMerge: 'Cancel', added: 'new', duplicate: 'duplicates', conflict: 'conflicts', missing: 'missing images', overLimit: 'over limit', unidentified: 'framings with unknown ownership', historyCount: 'history entries', backupExported: 'Backup exported', backupImported: 'Backup imported', backupFramings: 'framings', backupProfiles: 'display profiles', backupFavorites: 'favorites', backupUnmatched: 'Some profiles require a matching display layout', backupInvalid: 'Invalid or damaged backup file', backupTooLarge: 'Backup exceeds the size limit', backupImageMissing: 'An original image is missing. Restore the file before exporting.', backupImageUnsupported: 'An original image uses an unsupported format.', backupStorageFailed: 'Some framings could not be saved in local storage', backupError: 'Could not read or write the backup file', backupNote: 'Includes favorites, history, framings and display profiles. Review changes before merging.',
    saveDesktopProfile: 'SAVE DISPLAY PROFILE', restoreDesktopProfile: 'RESTORE DISPLAY PROFILE',
    desktopProfileSaved: 'DISPLAY PROFILE SAVED', desktopProfileRestored: 'DISPLAY PROFILE RESTORED',
    allDisplaysToast: 'ALL DISPLAYS',
    noSourceLink: 'NO SOURCE LINK', nothingChanged: 'NOTHING CHANGED', credentialsSaved: 'CREDENTIALS SAVED LOCALLY',
    localFolderAdded: 'LOCAL FOLDER ADDED', cacheCleared: 'CACHE CLEARED', cacheClearFailed: 'CACHE CLEAR FAILED',
    autoStartOn: 'AUTO START ON', autoStartOff: 'AUTO START OFF', localFolderNone: 'NO LOCAL FOLDER',
    ratingTitle: 'Wallhaven content ratings', ratingSfw: 'SFW', ratingSketchy: 'Sketchy', ratingNsfw: 'NSFW',
    ratingHint: 'Choose any combination. NSFW requires a Wallhaven API key. Other sources use their own ratings.',
    ratingSave: 'Save ratings and key', ratingSaved: 'Saved on this device', ratingNeedsKey: 'Ratings saved. Add a valid key to request NSFW content.',
    ratingStoredKey: 'Key saved · Enter a new key to replace it', ratingDirty: 'Unsaved changes', ratingWriteFailed: 'Could not save. Check that the data folder is writable.', ratingDenied: 'Wallhaven denied the request. Check the saved key.',
    onlineSources: 'ONLINE SOURCES', credentialsTitle: 'CREDENTIALS',
    credNote: 'Enter a new key to enable or update a source. Blank fields keep saved keys.',
    localLibrary: 'LOCAL LIBRARY', desktop: 'DESKTOP', language: 'LANGUAGE', keyboard: 'KEYBOARD',
    addLocalFolder: 'ADD LOCAL FOLDER', saveCredentials: 'SAVE CREDENTIALS', autoStart: 'AUTO START',
    windowMode: 'DISPLAY MODE', immersive: 'FULLSCREEN', window: 'WINDOW', clearCache: 'CLEAR CACHE',
    checking: 'CHECKING', available: 'AVAILABLE', blocked: 'BLOCKED', notConnected: 'NOT CONNECTED',
    keyShow: 'Show / hide', keyMode: 'Window / fullscreen', keyStep: 'Previous / next',
    keyFav: 'Favourite current', keySearch: 'Search', keyClear: 'Clear filters', keyExport: 'Export original', keyEsc: 'Dismiss / hide',
    keySuggest: 'Suggestions / accept',
    unsplashKey: 'UNSPLASH ACCESS KEY', pexelsKey: 'PEXELS API KEY',
    moreWallhaven: 'MORE WALLPAPERS', loadingMore: 'LOADING…', retryMore: 'RETRY',
    waitingForImages: 'LOOKING FOR MATCHING WALLPAPERS…', loadingPaused: 'AUTO-LOADING PAUSED. SELECT RETRY TO CONTINUE.',
    cacheLabel: 'CACHE', files: 'FILES', lockAvailable: 'LOCK SCREEN / WINRT AVAILABLE', lockBlocked: 'LOCK SCREEN / BLOCKED',
    okLabel: 'OK', failedLabel: 'FAILED',
    opened: 'OPENED', closed: 'CLOSED', settingsOpened: 'SETTINGS OPENED', settingsClosed: 'SETTINGS CLOSED',
    modeWindow: 'WINDOW MODE', modeFullscreen: 'FULLSCREEN MODE', nextItem: 'NEXT', prevItem: 'PREVIOUS',
    unknownSize: 'SIZE UNKNOWN', hideWindow: 'HIDE', clearFiltersAction: 'CLEAR ×',
    detailPureHint: 'HOLD SPACE FOR PURE PREVIEW · 0 RESET', framingHudZoom: 'ZOOM',
    aiSearchToggle: '✦ AI WEB', aiSearchPlaceholder: 'DESCRIBE SCENE, MOOD OR STYLE — PRESS ENTER FOR AI WEB SEARCH…',
    cancelAi: 'Cancel search', aiPartialFailure: 'Some sources failed', aiSearchFailed: 'Sources are temporarily unavailable. Try again shortly.', aiStopped: 'Search canceled',
    readDisplay: 'Checking displays', composeWallpaper: 'Rendering desktop framing', applyLock: 'Updating the lock screen', retryApply: 'Retry application',
    imageMissing: 'Original image missing. Check the local file.', imageDecode: 'Could not read the original. Check the file or source.', imageRejected: 'The source denied access or returned an invalid image. Check the source.', composeFailed: 'Could not render the framing. Adjust the zoom or try another image.', writeFailed: 'Windows could not update the wallpaper. Check your displays and wallpaper settings.', displayFailed: 'Could not read the desktop status. Check the Windows wallpaper settings and retry.', lockFailed: 'Windows could not update the lock screen. Check personalization settings and retry.',
    aiExitResults: 'EXIT AI RESULTS ×', aiSearching: 'AI SEARCHING THE WEB…', aiNoResults: 'NO MATCHING HD WALLPAPERS FOUND',
    aiSearchTitle: 'AI WEB SEARCH', aiSearchNote: 'Connect any OpenAI-compatible API (DeepSeek / OpenRouter / Ollama) or Google Gemini API. Keys stay on this machine only.',
    aiBaseUrlPh: 'API BASE URL (OPTIONAL, e.g. https://api.deepseek.com/v1)',
    aiModelPh: 'MODEL (e.g. deepseek-chat / gpt-4o-mini / gemini-2.5-flash)',
    aiApiKeyPh: 'AI API KEY', serperKeyPh: 'SERPER API KEY (GOOGLE IMAGES, OPTIONAL)', braveKeyPh: 'BRAVE SEARCH API KEY (OPTIONAL)',
    saveAiConfig: 'SAVE AI CONFIG', testAiConnection: 'TEST CONNECTION',
    aiSaved: 'AI CONFIG SAVED LOCALLY', aiTesting: 'TESTING AI CONNECTION…',
    aiTestOk: 'CONNECTED', aiTestFailed: 'CONNECTION FAILED', aiFallbackTag: 'WEB AGGREGATION', aiModeOn: 'AI WEB SEARCH ON', aiModeOff: 'STANDARD SEARCH'
  },
  ja: {
    previewDisplay: 'プレビュー画面', nextDisplay: 'プレビュー画面を切り替え', disconnected: '対象画面が切断されました。再選択してください',
    confirmDisplays: 'ディスプレイを確認しています', measuringSource: '元画像のサイズを確認しています', measureFailed: '元画像のサイズを取得できません',
    continueRecovery: '復元を続ける', finishRecovery: '現在のデスクトップを保持して復元を終了', archiveDamaged: '破損したログを保管してロックを解除',
    pendingDesktop: 'デスクトップの復元が未完了のため、適用を停止中', damagedDesktop: '復元ログが破損したため、適用を停止中',
    finishExplanation: '終了すると復元記録を保管し、各画面の現在の壁紙を保持します。',
    backupReady: '破損したログはバックアップ済みです。', backupNeeded: '破損したログのバックアップが必要です。', archiveExplanation: 'バックアップと保管が完了すると壁紙を適用できます。',
    finishedRecovery: '現在のデスクトップを保持して復元を終了しました', rollbackComplete: '元のデスクトップに復元しました', rollbackPartial: '完全な復元は未確認',
    screenRestored: '元の壁紙に復元済み', screenOriginal: '元の壁紙のため復元不要', screenExternal: '外部の変更を保持', screenUnverified: '復元結果未確認',
    lockSaveFailed: 'ロック画面設定を保存できませんでした', undoSaveFailed: 'デスクトップの取り消し記録を保存できませんでした',
    exportFramed: '現在の構図を書き出す', historyWriteFailed: '壁紙を適用しましたが、履歴を保存できませんでした',
    searchLoading: '検索中…', searchEmpty: '一致する結果はありません', clearSize: 'サイズ指定を解除して {n} 枚を表示', allFailed: 'すべての画像ソースで検索に失敗しました',
    plannerFallback: 'AI の計画に失敗したためキーワードで検索しました', pauseAuto: '自動読み込みを一時停止', resumeAuto: '自動読み込みを再開',
    previewLoading: 'プレビューを読み込み中…', searchTimeout: '検索タイムアウト', searchCooldown: '画像ソースのレート制限',
    shortEdge: '短辺 px', similar: '似た壁紙を探す', similarVisual: '配色・明暗の配置が近い', similarTags: '共通タグ', similarLoading: '似た壁紙を検索中…', similarEmpty: '関連性の高い壁紙が見つかりません', similarCharacter: '同じキャラクター · {0}', similarArtist: '同じ作者 · {0}', similarSeries: '同じシリーズ · {0}', similarTopic: '共通の題材 · {0}',
    scopeAll: 'すべて', scopeSaved: 'お気に入り', scopeHistory: '履歴',
    animeOnHint: 'オン · アニメ・二次元・イラスト', animeOffHint: 'オフ · 写真・実写（アニメ・イラスト・CG を除く）', genreAll: 'すべてのテーマ', genreAnime: 'アニメ', genreLandscape: '風景', genrePeople: '人物', genreAnimals: '動物',
    genreArchitecture: '街・建築', genreSpace: '宇宙', genreAbstract: '抽象・ミニマル', genreLabel: 'テーマ',
    toneAny: 'すべて', toneWarm: '暖色', toneCool: '寒色', toneGreen: '緑', toneMono: 'モノクロ', toneNeutral: '中間色',
    ratioAny: 'すべて', searchPlaceholder: '壁紙を検索', recentSearches: '最近の検索',
    clearSearchHistory: '履歴を消去',
    refresh: '更新', settings: '設定', backToTop: '先頭へ',
    sortLabel: '並び順', sortDefault: 'おすすめ', sortPopular: '人気', sortNewest: '新着',
    popularityFavorites: '保存', popularityViews: '閲覧',
    engineBad: '壁紙エンジン利用不可', display: 'ディスプレイ', images: '枚の画像',
    close: '閉じる', save: '保存', savedOn: '保存済み ◆', saveImageAs: '画像を保存', sourceLink: '出典 ↗',
    renameFavorite: '名前を変更', favoriteNameHint: '空欄にすると元の名前に戻ります。', cancelRename: 'キャンセル', confirmRename: '名前を保存',
    favoriteNameSaved: '名前を保存しました', favoriteNameInvalid: '文字または数字を含む60文字以内の名前を入力してください。',
    favoriteNameMissing: 'この壁紙はお気に入りから削除されています。',
    motionLibrary: '動く壁紙', motionFeatured: 'おすすめ壁紙', motionLocal: 'ローカル動画', motionImport: '動画を追加', motionSearch: 'おすすめ壁紙を検索',
    motionSearchAction: '検索', motionStop: '停止', motionEmptyLocal: 'MP4 または WebM の動画を追加してください。',
    motionEmptyFeatured: '一致する壁紙が見つかりません。', motionLoading: '壁紙を読み込み中…', motionStarting: '動画を準備中…',
    motionPlaying: '再生中', motionPaused: '全画面表示中は一時停止', motionReconnecting: '画面またはデスクトップの復帰を待機中',
    motionPreviewFailed: 'この動画をプレビューできません。',
    lockScreen: 'ロック画面', on: 'オン', off: 'オフ', monitor: 'モニター', allDisplays: 'すべて', oneDisplay: '1 ディスプレイ',
    apply: 'デスクトップに適用',
    applyLockScreen: 'ロック画面に適用', lockApplied: 'ロック画面の壁紙を適用しました',
    modeFill: '塗りつぶし', modeStretch: '引き伸ばし', modeFit: '全体表示', modeTile: '並べて表示', modeCenter: '中央', modeSpan: '画面横断',
    noteFill: '塗りつぶし · 比率を保ち裁断', noteStretch: '引き伸ばし · 比率無視', noteFit: '全体表示 · 比率維持',
    noteTile: '並べて表示 · 元サイズ', noteCenter: '中央 · 元サイズ', noteSpan: '画面横断 · 全ディスプレイへ',
    nothing: 'この号には何もありません', noCharacterMatch: 'キャラクター名と作品名の両方に一致する壁紙がありません', imageUnavailable: '画像を読み込めません', bootFailed: '起動失敗',
    preparingWallpaper: '壁紙を準備しています', downloadingWallpaper: '元画像をダウンロードしています',
    applying: 'デスクトップに適用しています', applied: 'デスクトップに適用しました', applyFailed: '適用失敗',
    imageNetworkError: '元画像のサーバーに接続できません。再試行するか出典をご確認ください。',
    desktopChanged: '適用前に壁紙設定または画面構成が変わりました。対象の画面を確認して再試行してください。',
    filtersCleared: '絞り込みを解除', savedToast: '保存しました', removed: '解除しました',
    refreshing: 'ソースを更新中', indexed: '枚を索引化', searchUnavailable: '一部のオンラインソースに接続できません', usingCache: 'キャッシュ使用中',
    imageSaved: '画像を保存しました', cancelled: 'キャンセル', saveFailed: '保存失敗', savingImage: '画像を保存中',
    saveFraming: '構図を保存', resetFraming: '構図をリセット', framingSaved: 'この画像の構図を保存しました', framingReset: '既定の構図に戻しました',
    framingControls: 'Ctrl＋ホイールで拡大縮小 · ドラッグで移動 · ホイールで画像切替',
    undoWallpaper: '最後の適用を取り消す', wallpaperUndone: '以前の壁紙に戻しました',
    desktopProfileNote: '各画面の壁紙を保存します。同じ画面構成を再接続すると復元されます。',
    characterActive: '今回の検索はキャラクターイラスト', characterSwitch: 'キャラクターイラストに切り替え', characterPhoto: '写真モードでキャラクター名が指定されています', characterPending: '作品名と正式なキャラクター名を確認してください', characterEmpty: '安全な一致結果はありません', characterUnavailable: '画像ソースに接続できません',
    librarySync: 'お気に入りと履歴', exportBackup: 'バックアップを書き出す', importBackup: 'バックアップを統合', importLegacy: '旧版フォルダーを読み込む', confirmMerge: '統合する', cancelMerge: 'キャンセル', added: '新規', duplicate: '重複', conflict: '競合', missing: '画像不足', overLimit: '上限超過', unidentified: '帰属不明の構図', historyCount: '件の履歴', backupExported: 'バックアップを保存しました', backupImported: 'バックアップを読み込みました', backupFramings: '件の構図', backupProfiles: '件の画面設定', backupFavorites: '件のお気に入り', backupUnmatched: '一部の画面設定は一致する画面構成が必要です', backupInvalid: '無効または破損したバックアップです', backupTooLarge: 'バックアップがサイズ制限を超えています', backupImageMissing: '元画像がありません。ファイルを復元してから書き出してください。', backupImageUnsupported: '未対応の形式の元画像が含まれています。', backupStorageFailed: '一部の構図をローカルに保存できませんでした', backupError: 'バックアップを読み書きできませんでした', backupNote: 'お気に入り、履歴、構図、画面設定を含みます。統合前に変更を確認できます。',
    saveDesktopProfile: '画面設定を保存', restoreDesktopProfile: '画面設定を復元',
    desktopProfileSaved: '画面設定を保存しました', desktopProfileRestored: '画面設定を復元しました',
    allDisplaysToast: 'すべてのディスプレイ',
    noSourceLink: '出典リンクなし', nothingChanged: '変更なし', credentialsSaved: '認証情報を保存しました',
    localFolderAdded: 'ローカルフォルダを追加', cacheCleared: 'キャッシュを削除', cacheClearFailed: '削除失敗',
    autoStartOn: '自動起動 オン', autoStartOff: '自動起動 オフ', localFolderNone: 'ローカルフォルダなし',
    ratingTitle: 'Wallhaven コンテンツ区分', ratingSfw: '全年齢', ratingSketchy: 'センシティブ', ratingNsfw: '成人向け',
    ratingHint: '複数選択できます。成人向けには Wallhaven API キーが必要です。他の提供元には各社の区分が適用されます。',
    ratingSave: '区分とキーを保存', ratingSaved: 'この端末に保存しました', ratingNeedsKey: '区分を保存しました。成人向けの取得には有効なキーが必要です。',
    ratingStoredKey: 'キー保存済み · 新しいキーで変更できます', ratingDirty: '未保存の変更があります', ratingWriteFailed: '保存できません。データフォルダーに書き込めるか確認してください。', ratingDenied: 'Wallhaven がリクエストを拒否しました。保存したキーを確認してください。',
    onlineSources: 'オンラインソース', credentialsTitle: '認証情報',
    credNote: '新しいキーで提供元を有効化・更新できます。空欄の場合は保存済みのキーを保持します。',
    localLibrary: 'ローカルライブラリ', desktop: 'デスクトップ', language: '言語', keyboard: 'キーボード',
    addLocalFolder: 'ローカルフォルダを追加', saveCredentials: '認証情報を保存', autoStart: '自動起動',
    windowMode: '表示モード', immersive: '全画面', window: 'ウィンドウ', clearCache: 'キャッシュ削除',
    checking: '確認中', available: '利用可', blocked: '制限', notConnected: '未接続',
    keyShow: '表示 / 非表示', keyMode: 'ウィンドウ / 全画面', keyStep: '前 / 次',
    keyFav: '現在を保存', keySearch: '検索', keyClear: '絞り込み解除', keyExport: '元画像を書き出す', keyEsc: '閉じる / 非表示',
    keySuggest: '候補 / 確定',
    unsplashKey: 'UNSPLASH アクセスキー', pexelsKey: 'PEXELS API キー',
    moreWallhaven: '壁紙をもっと見る', loadingMore: '読み込み中…', retryMore: '再試行',
    waitingForImages: '条件に合う壁紙を検索中…', loadingPaused: '自動読み込みが停止しました。再試行してください。',
    cacheLabel: 'キャッシュ', files: 'ファイル', lockAvailable: 'ロック画面 / WINRT 利用可', lockBlocked: 'ロック画面 / 制限',
    okLabel: '成功', failedLabel: '失敗',
    opened: '開きました', closed: '閉じました', settingsOpened: '設定を開きました', settingsClosed: '設定を閉じました',
    modeWindow: 'ウィンドウモード', modeFullscreen: '全画面モード', nextItem: '次へ', prevItem: '前へ',
    unknownSize: 'サイズ不明', hideWindow: '隠す', clearFiltersAction: '解除 ×',
    detailPureHint: 'Space長押しで純粋プレビュー · 0でリセット', framingHudZoom: '拡大',
    aiSearchToggle: '✦ AI 検索', aiSearchPlaceholder: '欲しい壁紙の雰囲気や色味を入力し、Enter で AI 全網検索…',
    cancelAi: '検索を中止', aiPartialFailure: '一部の画像ソースに接続できませんでした', aiSearchFailed: '画像ソースに接続できません。後でもう一度お試しください。', aiStopped: '検索を中止しました',
    readDisplay: '画面を確認しています', composeWallpaper: 'デスクトップの構図を生成しています', applyLock: 'ロック画面を更新しています', retryApply: '適用を再試行',
    imageMissing: '元画像が見つかりません。ファイルの場所をご確認ください。', imageDecode: '元画像を読み込めません。ファイルまたは出典をご確認ください。', imageRejected: '出典にアクセスできないか、無効な画像が返されました。', composeFailed: '構図を生成できませんでした。ズームを調整するか別の画像をお試しください。', writeFailed: 'Windows が壁紙を設定できませんでした。画面と壁紙設定をご確認ください。', displayFailed: 'デスクトップの状態を取得できません。Windows の壁紙設定をご確認ください。', lockFailed: 'Windows がロック画面を更新できませんでした。個人用設定をご確認ください。',
    aiExitResults: 'AI 結果を閉じる ×', aiSearching: 'AI がウェブを検索中…', aiNoResults: '一致する高解像度壁紙が見つかりません',
    aiSearchTitle: 'AI ウェブ検索', aiSearchNote: 'OpenAI 互換 API または Google Gemini API を設定して自然言語で壁紙を検索します。キーはこの端末にのみ保存されます。',
    aiBaseUrlPh: 'API BASE URL（空欄で既定値）', aiModelPh: 'MODEL（例: deepseek-chat / gemini-2.5-flash）',
    aiApiKeyPh: 'AI API KEY', serperKeyPh: 'SERPER API KEY（任意）', braveKeyPh: 'BRAVE API KEY（任意）',
    saveAiConfig: 'AI 設定を保存', testAiConnection: '接続テスト',
    aiSaved: 'AI 設定を保存しました', aiTesting: '接続テスト中…',
    aiTestOk: '接続成功', aiTestFailed: '接続失敗', aiFallbackTag: 'ウェブ統合検索', aiModeOn: 'AI 検索オン', aiModeOff: '通常検索'
  }
};

let lang = 'zh';
const t = k => (I18N[lang] && I18N[lang][k]) || (I18N.en && I18N.en[k]) || k;

const MODES = [
  ['fill', 'modeFill', 'noteFill'], ['stretch', 'modeStretch', 'noteStretch'],
  ['fit', 'modeFit', 'noteFit'], ['tile', 'modeTile', 'noteTile'],
  ['center', 'modeCenter', 'noteCenter'], ['span', 'modeSpan', 'noteSpan']
];
const { DEFAULT_FRAMING, imagePlacement, monitorBounds, framingViewport, frameOwnerKey } = window.framingGeometry;
const FRAMING_KEY_PREFIX = 'wallscape.framing:';
const MIN_PREVIEW_ZOOM = 0.25;
const MAX_PREVIEW_ZOOM = 5;
const TONES = [['any', 'toneAny'], ['warm', 'toneWarm'], ['cool', 'toneCool'], ['green', 'toneGreen'], ['mono', 'toneMono'], ['neutral', 'toneNeutral']];
const GENRES = wallpaperSearch.genreIds.map(id => [id, 'genre' + id[0].toUpperCase() + id.slice(1)]);
const RATIOS = [['any', 'ratioAny'], ['16:9', '16:9'], ['16:10', '16:10'], ['4:3', '4:3'], ['1:1', '1:1'], ['ultrawide', 'ULTRA'], ['portrait', 'PORT']];
/* Resolution buckets use the SHORT edge, so portrait artwork is judged fairly.
   Sources without real dimensions are never guessed - they only match ANY / —. */
const RESOLUTIONS = [['any', 'ANY'], ['sd', '<720'], ['hd', '720–1079'], ['fhd', '1080–1439'], ['qhd', '1440–2159'], ['uhd', '2160+'], ['unknown', '—']];
const SOURCE_NAMES = { bing: 'BING', github: 'OPEN', anime: 'ANIME', nekos: 'NEKOS', commons: 'COMMONS', unsplash: 'UNSPLASH', pexels: 'PEXELS', wallhaven: 'WALLHAVEN', local: 'LOCAL' };
const RECENT_SEARCHES_KEY = 'wallscape.recentSearches';
const MAX_RECENT_SEARCHES = 10;
const FILTER_KEYS = ['scope', 'animeOnly', 'genre', 'tone', 'ratio', 'resolution', 'sort'];
const SORTS = ['relevance', 'popular', 'newest'];
let stageW = framingGeometry.FRAME_WIDTH;
let stageH = framingGeometry.FRAME_HEIGHT;
let stageAspect = stageW / stageH;

function updateStageAspect(aspect) {
  if (!Number.isFinite(aspect) || aspect <= 0) return false;
  const clamped = Math.max(0.5, Math.min(3.6, aspect));
  let nextW, nextH;
  if (clamped >= 1) {
    nextH = 900;
    nextW = Math.round(Math.max(1200, Math.min(2160, nextH * clamped)));
  } else {
    nextW = 1080;
    nextH = Math.round(Math.max(1200, Math.min(2160, nextW / clamped)));
  }
  const changed = nextW !== stageW || nextH !== stageH;
  stageW = nextW;
  stageH = nextH;
  stageAspect = clamped;
  const root = document.documentElement.style;
  root.setProperty('--stage-w', stageW + 'px');
  root.setProperty('--stage-h', stageH + 'px');
  return changed;
}

function formatAspectLabel(w, h) {
  if (!w || !h) return '';
  const r = w / h;
  const presets = [
    [16 / 9, '16:9'], [16 / 10, '16:10'], [3 / 2, '3:2'], [4 / 3, '4:3'],
    [21 / 9, '21:9'], [32 / 9, '32:9'], [9 / 16, '9:16'], [10 / 16, '10:16'], [1, '1:1']
  ];
  for (const [val, label] of presets) {
    if (Math.abs(r - val) / val < 0.03) return label;
  }
  const gcd = (a, b) => b ? gcd(b, a % b) : a;
  const g = gcd(Math.round(w), Math.round(h)) || 1;
  const rw = Math.round(w / g), rh = Math.round(h / g);
  return rw <= 40 && rh <= 40 ? `${rw}:${rh}` : `${r.toFixed(2)}:1`;
}

// Initialize immediately from the host display so first paint matches screen ratio.
updateStageAspect(screen.width && screen.height ? screen.width / screen.height : 16 / 9);
const PRESS_SEL = '.filter-word, .mode, .strip-action, .strip-motion-badge, .win-action, .settings-action, .language-word, .mode-word, #apply-bar, #btn-settings-close, .card, .suggestion';

const S = {
  items: [], sources: [], settings: {}, favorites: [], history: [],
  credentials: {}, folders: [], status: null, background: null,
  scope: 'all', animeOnly: false, genre: 'all', tone: 'any', ratio: 'any', resolution: 'any', sort: 'relevance', query: '',
  filtered: [], current: null, currentCard: null, previewImage: null, framing: DEFAULT_FRAMING,
  style: 'fill', lockStyle: null, lockScreen: false, monitorId: null, monitors: [], busy: false, undoAvailable: false, pendingRecovery: false,
  aiMode: false, aiResults: null, aiMeta: null, aiBusy: false, aiProviderDraft: 'openai', aiSortActive: false
};

let toastTimer = null, refreshing = false;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let detailCloseTimer, detailReturnFocus;
let displayQuery = null, displayState = 'pending';
let recoveryRevision = 0;
let recoveryConfirmation = null;
let recoveryError = '';
let desktopRecovery = { kind: 'none' };
let refreshMotionRecovery = () => {};
let apiEventsBound = false;
let previewDisplayId = null, targetDisconnected = false;
let removalRevision = 0, selectedRevision = 0;
let cancelPreviewGesture = () => {};
let pointerRect = null;
let applyingPreview = null;
let previewTurn = null;
let previewLayout = null;
let targetFraming = { ...DEFAULT_FRAMING };
let framingRaf = 0;
let framingLastTs = 0;
let lastHudZoom = -1;
let hoverPaperTimer = 0;
let basePaperUrl = null;
let suggestList = [], suggestIndex = -1, composingSearch = false;
let suggestionsQuery = null;
let onlineRequest = 0, onlineSearchKey = '', onlineItems = new Map();
const wallhavenBrowseFeeds = new Map();
let wallhavenNextSearchPage, loadingMore = false;
let autoLoadTimer = 0, wallhavenAutoAfter = 0, wallhavenRetryAt = 0;
let autoLoadFailures = 0, autoLoadPaused = false;
let onlineStatus = '', onlineMeta = null;
let refreshQueued = false;
const PAGE_LOAD_INTERVAL = 2200;
const MAX_AUTO_FAILURES = 2;
let indexedItems = new Map(), recentSearches = loadRecentSearches();
let favoriteById = new Map();
const cardItems = new WeakMap();
const cardsById = new Map();
const cardBoxes = new WeakMap();
let galleryLayout;
let gridLayoutFrame = 0;
const io = new IntersectionObserver(entries => {
  for (const e of entries) {
    if (!e.isIntersecting || !e.target.isConnected) continue;
    loadCardImage(e.target);
    io.unobserve(e.target);
  }
}, { root: $('#grid'), rootMargin: '360px 0px' });

/* ---------------- boot ---------------- */
let paperRevision = 0;

async function boot() {
  bindApiEvents();
  const snapshot = desktopRecovery;
  const d = await api.bootstrap();
  S.items = d.items || [];
  S.sources = d.sources || [];
  S.settings = d.settings || {};
  setFavorites(d.favorites || []);
  S.history = d.history || [];
  importedFrames = new Map(d.libraryFramings || []);
  S.credentials = d.credentials || {};
  S.folders = d.folders || [];
  S.status = d.status || null;
  S.style = MODES.some(([value]) => value === S.settings.style) ? S.settings.style : 'fill';
  if (d.display?.aspect) updateStageAspect(d.display.aspect);
  if (snapshot === desktopRecovery) updateRecovery(d);
  lang = ['zh', 'en', 'ja'].includes(S.settings.language) ? S.settings.language : 'zh';

  S.scope = S.settings.scope || 'all';
  S.animeOnly = Boolean(S.settings.animeOnly);
  const genre = wallpaperSearch.normalizeGenre(S.settings.genre);
  S.genre = GENRES.some(([id]) => id === genre) ? genre : 'all';
  S.tone = S.settings.tone || 'any';
  S.ratio = S.settings.ratio || 'any';
  S.resolution = S.settings.resolution || 'any';
  S.sort = SORTS.includes(S.settings.sort) ? S.settings.sort : 'relevance';
  paintSort();
  S.query = '';
  $('#search').value = '';

  if (S.items[0]) setPaper(thumbOf(S.items[0]));
  paintDate();
  indexCatalog();
  applyI18n();
  applyFilters();
  render();
  bind();
  bindFeedback();
  bindWindowDrag();
  api.startSources();
  confirmDisplays();
  loadGenreFeed();
  queueWallhavenAutoLoad();
  layout();
  const startupPaperRevision = paperRevision;
  const reveal = () => {
    $('#boot-curtain').classList.add('is-done');
    api.readStartupPaper().then(url => {
      if (url && startupPaperRevision === paperRevision) setPaper(url);
    }).catch(() => {});
  };
  if (reducedMotion.matches) reveal();
  else requestAnimationFrame(reveal);

  if (S.settings.pendingFeedback) {
    const key = S.settings.pendingFeedback;
    S.settings.pendingFeedback = '';
    api.setSettings({ pendingFeedback: '' });
    setTimeout(() => toast(t(key)), 450);
  }
}

/* Uniform scale of the adaptive stage. No reflow, no per-element resizing. */
function layout() {
  pointerRect = null;
  const w = window.innerWidth, h = window.innerHeight;
  const s = Math.min(w / stageW, h / stageH);
  const x = (w - stageW * s) / 2, y = (h - stageH * s) / 2;
  const root = document.documentElement.style;
  root.setProperty('--stage-w', stageW + 'px');
  root.setProperty('--stage-h', stageH + 'px');
  root.setProperty('--stage-s', String(s));
  root.setProperty('--stage-x', x + 'px');
  root.setProperty('--stage-y', y + 'px');
  requestAnimationFrame(() => {
    const stage = $('#stage').getBoundingClientRect();
    const banner = $('#ai-banner');
    let lowerEdge = $('#searchbar').getBoundingClientRect().bottom;
    if (suggestionsOpen()) lowerEdge = Math.max(lowerEdge, $('#search-assist').getBoundingClientRect().bottom);
    if (banner && !banner.hidden) lowerEdge = Math.max(lowerEdge, banner.getBoundingClientRect().bottom);
    const input = $('#search').getBoundingClientRect();
    const scale = s || 1;
    root.setProperty('--suggestions-left', (input.left - stage.left) / scale + 'px');
    root.setProperty('--grid-top', Math.ceil((lowerEdge - stage.top) / scale + 16) + 'px');
    queueGridLayout();
    paintGridProgress();
    queueWallhavenAutoLoad();
  });
}

function applyI18n() {
  document.body.className = 'lang-' + lang;
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : lang === 'ja' ? 'ja' : 'en';
  document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll('[data-i18n-ph]').forEach(el => { el.placeholder = t(el.dataset.i18nPh); });
  $('#search').setAttribute('aria-label', t('searchPlaceholder'));
  $('#suggestions').setAttribute('aria-label', t('searchPlaceholder'));
  $('#genre-block').setAttribute('aria-label', t('genreLabel'));
  $('#btn-save-framing').title = t('framingControls');
  paintWallhavenMore();
  document.querySelectorAll('.language-word').forEach(w =>
    w.classList.toggle('is-active', w.dataset.lang === lang));
  paintModeWords();
  paintAiMode();
  buildFilters();
  buildModes();
  paintEngineStatus();
  paintSide();
  if (S.current) paintDetailFavorite();
  for (const card of cardsById.values()) card.querySelector('.card-fallback').textContent = t('imageUnavailable');
  render();
  if ($('#settings').classList.contains('is-open')) openSettings();
}

function paintModeWords() {
  const cur = S.settings.windowMode === 'window' ? 'window' : 'immersive';
  document.querySelectorAll('.mode-word').forEach(w =>
    w.classList.toggle('is-active', w.dataset.mode === cur));
  const modeBtn = $('#btn-win-mode');
  if (modeBtn) modeBtn.textContent = t(cur === 'window' ? 'immersive' : 'window');
}

function setLanguage(next) {
  if (!['zh', 'en', 'ja'].includes(next) || next === lang) return;
  lang = next;
  S.settings.language = next;
  api.setSettings({ language: next });
  applyI18n();
  toast({ zh: '中文', en: 'ENGLISH', ja: '日本語' }[next]);
}

function persistFilters() {
  const patch = {};
  for (const k of FILTER_KEYS) patch[k] = S[k];
  api.setSettings(patch);
}

function paintDate() {
  const n = new Date();
  $('#edge-date').textContent = `${n.getFullYear()}.${pad(n.getMonth() + 1, 2)}.${pad(n.getDate(), 2)}`;
}

function paintEngineStatus() {
  const el = $('#engine-status');
  const unavailable = S.status?.ok === false;
  el.textContent = unavailable ? t('engineBad') : '';
  el.title = unavailable ? S.status.error || '' : '';
  el.hidden = !unavailable;
}

function setPaper(url, transient = false) {
  if (!url) return;
  if (!transient) basePaperUrl = url;
  const safe = String(url).replace(/["')]/g, encodeURIComponent);
  $('#paper-image').style.backgroundImage = `url("${safe}")`;
}

/* ---------------- click feedback ---------------- */
function inkAt(cx, cy) {
  const stage = $('#stage');
  if (!stage) return;
  const r = stage.getBoundingClientRect();
  const s = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--stage-s')) || 1;
  const el = document.createElement('div');
  el.className = 'ink';
  el.style.left = ((cx - r.left) / s) + 'px';
  el.style.top = ((cy - r.top) / s) + 'px';
  stage.appendChild(el);
  setTimeout(() => el.remove(), 460);
}

function bindFeedback() {
  document.addEventListener('pointerdown', e => {
    if (reducedMotion.matches) return;
    inkAt(e.clientX, e.clientY);
    const el = e.target.closest(PRESS_SEL);
    if (!el) return;
    el.classList.add('is-pressed');
    setTimeout(() => el.classList.remove('is-pressed'), 170);
  }, true);
  document.addEventListener('dragstart', e => e.preventDefault());
  document.addEventListener('selectstart', e => {
    if (!e.target.closest('#search, #favorite-name, #motion-search, .cred')) e.preventDefault();
  });
}

/* ---------------- window drag + resize ---------------- */
function bindWindowDrag() {
  const m = $('#masthead');
  if (m) {
    let pointerId = null;
    function endDrag(event) {
      if (pointerId === null || (event.pointerId != null && event.pointerId !== pointerId)) return;
      const id = pointerId;
      pointerId = null;
      if (m.hasPointerCapture(id)) m.releasePointerCapture(id);
      api.dragEnd();
    }
    m.addEventListener('pointerdown', e => {
      if (pointerId !== null || e.button !== 0 || e.target.closest('#window-controls')) return;
      if (S.settings.windowMode !== 'window') return;
      m.setPointerCapture(e.pointerId);
      pointerId = e.pointerId;
      api.dragStart();
    });
    m.addEventListener('pointermove', e => { if (e.pointerId === pointerId) api.dragMove(); });
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) m.addEventListener(event, endDrag);
    window.addEventListener('blur', endDrag);
  }
  api.on('window:resized', payload => {
    if (['window', 'immersive'].includes(payload?.mode)) {
      S.settings.windowMode = payload.mode;
      paintModeWords();
      toast(t(payload.mode === 'window' ? 'modeWindow' : 'modeFullscreen'));
    }
    layout();
  });
  if (typeof ResizeObserver !== 'undefined') {
    try { new ResizeObserver(() => layout()).observe(document.documentElement); } catch (e) { /* ignore */ }
  }
}

/* ---------------- search suggestions ---------------- */
function indexCatalog() {
  indexedItems = new Map(S.items.map(item => [item.id, item]));
}

function loadRecentSearches() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_SEARCHES_KEY));
    return Array.isArray(list) ? list.filter(term => typeof term === 'string' && term.trim() && term.length <= 120)
      .slice(0, MAX_RECENT_SEARCHES) : [];
  } catch { return []; }
}

function saveRecentSearches(list) {
  recentSearches = list;
  try { localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(list)); } catch {}
}

function rememberSearch(term) {
  const query = wallpaperSearch.normalize(term);
  if (!query) return;
  saveRecentSearches([term, ...recentSearches.filter(entry => wallpaperSearch.normalize(entry) !== query)]
    .slice(0, MAX_RECENT_SEARCHES));
}

function clearRecentSearches() {
  saveRecentSearches([]);
  closeSuggestions();
}

function closeSuggestions() {
  const box = $('#suggestions');
  const wasOpen = box.classList.contains('is-on');
  box.classList.remove('is-on');
  box.replaceChildren();
  $('#search').setAttribute('aria-expanded', 'false');
  $('#search').removeAttribute('aria-activedescendant');
  $('#search').removeAttribute('aria-keyshortcuts');
  $('#btn-clear-search-history').hidden = true;
  suggestList = [];
  suggestIndex = -1;
  suggestionsQuery = null;
  if (wasOpen) layout();
}

function acceptSuggestion(word) {
  $('#search').value = word;
  S.query = word;
  resetOnlineSearch();
  $('#grid').scrollTop = 0;
  renderSearch();
  submitSearch();
}

function paintSuggestionActive() {
  document.querySelectorAll('#suggestions .suggestion').forEach((el, i) => {
    el.classList.toggle('is-active', i === suggestIndex);
    el.setAttribute('aria-selected', String(i === suggestIndex));
  });
  if (suggestIndex >= 0) $('#search').setAttribute('aria-activedescendant', `suggestion-${suggestIndex}`);
  else $('#search').removeAttribute('aria-activedescendant');
}

function updateSuggestions() {
  const input = $('#search');
  const box = $('#suggestions');
  if (S.aiMode || composingSearch || document.activeElement !== input) return;
  const history = !wallpaperSearch.normalize(input.value);
  const next = history ? recentSearches : wallpaperSearch.suggest(scopedItems(), input.value, recentSearches, 6, customName);
  if (suggestionsQuery === input.value && next.length === suggestList.length &&
      next.every((word, index) => word === suggestList[index])) return;
  suggestList = next;
  suggestIndex = -1;
  if (!suggestList.length) {
    closeSuggestions();
    suggestionsQuery = input.value;
    return;
  }
  suggestionsQuery = input.value;
  box.replaceChildren();
  box.setAttribute('aria-label', t(history ? 'recentSearches' : 'searchPlaceholder'));
  $('#btn-clear-search-history').hidden = !history;
  if (history) input.setAttribute('aria-keyshortcuts', 'Control+Delete');
  else input.removeAttribute('aria-keyshortcuts');
  if (history) {
    const heading = document.createElement('div');
    heading.className = 'suggestion-heading';
    heading.setAttribute('aria-hidden', 'true');
    heading.textContent = t('recentSearches');
    box.appendChild(heading);
  }
  const options = document.createElement('div');
  options.className = 'suggestion-items';
  options.setAttribute('role', 'presentation');
  suggestList.forEach((word, index) => {
    const el = document.createElement('div');
    el.id = `suggestion-${index}`;
    el.className = 'suggestion';
    el.setAttribute('role', 'option');
    el.textContent = word;
    el.title = word;
    el.addEventListener('mousedown', event => event.preventDefault());
    el.addEventListener('click', () => acceptSuggestion(word));
    options.appendChild(el);
  });
  box.appendChild(options);
  paintSuggestionActive();
  box.classList.add('is-on');
  input.setAttribute('aria-expanded', 'true');
  layout();
}

function suggestionsOpen() {
  const box = $('#suggestions');
  return !!(box && box.classList.contains('is-on') && suggestList.length);
}

function refreshSuggestions() {
  if (suggestIndex < 0 && suggestionsQuery && suggestionsQuery === $('#search').value) updateSuggestions();
}

/* ---------------- filters ---------------- */
function buildFilters() {
  const groups = [
    ['scope-block', 'scope', [['all', 'scopeAll'], ['saved', 'scopeSaved'], ['history', 'scopeHistory']]],
    ['anime-block', 'animeOnly', [[true, 'genreAnime']]],
    ['genre-block', 'genre', GENRES],
    ['tone-block', 'tone', TONES],
    ['ratio-block', 'ratio', RATIOS],
    ['resolution-block', 'resolution', RESOLUTIONS]
  ];
  for (const [blockId, key, options] of groups) {
    const block = $('#' + blockId);
    if (!block) continue;
    block.innerHTML = '';
    if (key === 'resolution') {
      const label = document.createElement('span');
      label.className = 'resolution-label';
      label.textContent = t('shortEdge');
      block.appendChild(label);
    }
    for (const [value, labelKey] of options) {
      const b = document.createElement('button');
      const sizeFilter = key === 'resolution' || key === 'ratio';
      const active = Array.isArray(S[key]) ? S[key].includes(value) : S[key] === value;
      b.className = 'filter-word' + (active ? ' is-active' : '');
      if (key === 'animeOnly') {
        b.setAttribute('role', 'switch');
        b.setAttribute('aria-checked', String(S.animeOnly));
        b.title = t(S.animeOnly ? 'animeOnHint' : 'animeOffHint');
      } else b.setAttribute('aria-pressed', String(active));
      b.textContent = t(labelKey);
      if (key === 'resolution') b.title = value === 'unknown' ? t('unknownSize') : t('shortEdge') + ' · ' + t(labelKey);
      b.addEventListener('click', event => {
        let next = key === 'animeOnly' ? !S.animeOnly : value;
        if (sizeFilter && value !== 'any' && (event.ctrlKey || event.metaKey)) {
          const selected = wallpaperSearch.selectedBuckets(S[key]);
          const values = active ? selected.filter(v => v !== value) : [...selected, value];
          next = values.length > 1 ? values : values[0] || 'any';
        }
        if (S[key] === next) return;
        const restart = ['scope', 'animeOnly', 'genre', 'ratio', 'resolution'].includes(key);
        const submitted = Boolean(onlineSearchKey || onlineMeta);
        if (restart) resetOnlineSearch();
        if (key === 'animeOnly') illustrationQuery = null;
        S[key] = next;
        persistFilters();
        $('#grid').scrollTop = 0;
        buildFilters(); applyFilters(); render();
        toast(`${t(labelKey)} · ${pad(S.filtered.length)}`);
        if (['animeOnly', 'genre', 'tone', 'ratio', 'resolution'].includes(key) && (S.aiResults || S.aiBusy) && S.aiMode && $('#search').value.trim()) {
          submitAiSearch();
          return;
        }
        loadGenreFeed();
        if (restart && submitted && S.scope === 'all' && S.resolution !== 'unknown') submitSearch(false);
      });
      block.appendChild(b);
    }
  }
  paintClearFilters();
  layout();
}

function paintClearFilters() {
  const btn = $('#btn-clear-filters');
  if (!btn) return;
  const active = S.scope !== 'all' || S.animeOnly || S.genre !== 'all' || S.tone !== 'any' ||
    S.ratio !== 'any' || S.resolution !== 'any' || Boolean(S.query.trim()) || Boolean(S.aiResults);
  btn.hidden = !active;
}

function clearFilters() {
  illustrationQuery = null;
  S.scope = 'all'; S.animeOnly = false; S.genre = 'all'; S.tone = 'any'; S.ratio = 'any';
  S.resolution = 'any'; S.query = '';
  cancelAiSearch();
  S.aiResults = null; S.aiMeta = null;
  $('#search').value = '';
  resetOnlineSearch();
  closeSuggestions();
  paintAiBanner();
  persistFilters();
  $('#grid').scrollTop = 0;
  buildFilters(); applyFilters(); render();
  toast(t('filtersCleared'));
}

function paintAiMode() {
  const bar = $('#searchbar');
  const mark = $('#search-mark');
  const btn = $('#btn-ai-mode');
  const input = $('#search');
  if (bar) {
    bar.classList.toggle('is-ai-mode', S.aiMode);
    bar.classList.toggle('is-ai-loading', S.aiBusy);
  }
  if (mark) mark.textContent = S.aiMode ? '✦' : '/';
  if (btn) {
    btn.classList.toggle('is-active', S.aiMode);
    btn.setAttribute('aria-pressed', String(S.aiMode));
  }
  if (input) input.placeholder = t(S.aiMode ? 'aiSearchPlaceholder' : 'searchPlaceholder');
}

function searchOutcome(result, attempted = result.total) {
  if (result.ok === false) return result.items?.length ? 'aiPartialFailure' : 'allFailed';
  if (['failed', 'cooldown'].includes(result.status)) return 'allFailed';
  if (result.status === 'partial') return 'aiPartialFailure';
  const failures = result.issues?.length || result.failed?.length || 0;
  if (failures) return failures >= attempted ? 'allFailed' : 'aiPartialFailure';
  return result.items?.length ? '' : 'searchEmpty';
}

function searchReason(result) {
  if (result?.status === 'timeout' || result?.issues?.some(i => i.code === 'TIMEOUT')) return t('searchTimeout');
  if (result?.status === 'cooldown' || result?.issues?.some(i => i.code === 'COOLDOWN')) return t('searchCooldown');
  return '';
}

function issueDetails(result) {
  if (!result?.issues?.length) return result?.failed?.join(' / ') || '';
  return result.issues.map(issue => [issue.channel, issue.code,
    Number.isFinite(issue.retryAt) && new Date(issue.retryAt).toLocaleTimeString(lang)].filter(Boolean).join(' ')).join(' / ');
}

function aiStatus() {
  if (characterNotice()) return characterNotice();
  if (!S.aiBusy && S.aiMeta?.characterStatus) return S.aiMeta.characterStatus;
  if (S.aiBusy) return 'aiSearching';
  if (S.aiMeta?.stopped) return 'aiStopped';
  const status = searchOutcome(S.aiMeta || {});
  return status === 'searchEmpty' && selectedCharacterIntent()?.series
    ? 'noCharacterMatch' : status;
}

function paintAiBanner() {
  const banner = $('#ai-banner');
  const text = $('#ai-banner-text');
  if (!banner || !text) return;
  $('#btn-ai-cancel').hidden = !S.aiBusy;
  $('#btn-ai-exit').hidden = S.aiBusy;
  if (!S.aiResults && !S.aiBusy) {
    banner.hidden = true;
    text.textContent = '';
    layout();
    return;
  }
  const meta = S.aiMeta || {};
  const tag = meta.aiUsed
    ? `✦ AI (${(meta.model || meta.provider || 'API').toUpperCase()})`
    : `✦ ${t('aiFallbackTag')}`;
  const channels = (meta.channels || []).map(c => `${c.name} ${c.count}`).join(' · ');
  const status = aiStatus();
  const progress = S.aiBusy && meta.total ? meta.completed + '/' + meta.total : '';
  const planning = (meta.planningDegraded || meta.aiError) && t('plannerFallback');
  const parts = [illustrationQuery === S.query && t('characterActive'), status && t(status), progress, searchReason(meta), planning, meta.plan && tag, meta.plan?.summary,
    channels, meta.failed?.join(' / ')].filter(Boolean);
  text.textContent = parts.join(' · ');
  text.title = [text.textContent, issueDetails(meta)].filter(Boolean).join(' · ');
  banner.hidden = false;
  layout();
}

let aiRequestId = 0;

function cancelAiSearch() {
  if (!S.aiBusy) return false;
  api.aiCancel(aiRequestId++);
  S.aiBusy = false;
  S.aiMeta = { ...S.aiMeta, stopped: true };
  paintAiMode();
  paintSearchCount();
  return true;
}

function exitAiResults() {
  cancelAiSearch();
  if (!S.aiResults) return;
  S.aiResults = null;
  S.aiMeta = null;
  S.aiSortActive = false;
  paintAiBanner();
  paintClearFilters();
  $('#grid').scrollTop = 0;
  renderSearch();
}

function updateAiResults(result) {
  S.aiResults = [...(result.items || []), ...(result.excludedBySize || [])];
  S.aiMeta = result;
  paintAiBanner();
  paintClearFilters();
  renderSearch(false, true);
}

async function submitAiSearch() {
  const prompt = $('#search').value.trim();
  if (!prompt) return;
  cancelAiSearch();
  resetOnlineSearch();
  const id = ++aiRequestId;
  S.query = prompt;
  if (favoriteQuery()) {
    if (S.aiResults) exitAiResults();
    renderSearch();
    return;
  }
  closeSuggestions();
  rememberSearch(prompt);
  S.aiBusy = true;
  S.aiSortActive = false;
  $('#grid').scrollTop = 0;
  paintAiMode();
  updateAiResults({});
  let result;
  try {
    const primary = previewMonitors()[0];
    const displayRatio = primary ? formatAspectLabel(primary.width, primary.height) : formatAspectLabel(stageW, stageH);
    const displayRatioBucket = primary ? ratioOf(primary.width, primary.height) : ratioOf(stageW, stageH);
    result = await api.aiSearch(id, prompt, {
      genre: S.genre, animeOnly: characterStyle(), tone: S.tone, ratio: S.ratio, resolution: S.resolution, displayRatio, displayRatioBucket
    });
  } catch {
    result = { ok: false };
  }
  if (id !== aiRequestId) return;
  S.aiBusy = false;
  paintAiMode();
  updateAiResults(result?.ok ? result : { ...S.aiMeta, ...result, items: S.aiResults, ok: false });
  const outcome = aiStatus();
  toast(outcome ? t(outcome) : '✦ ' + pad(S.filtered.length) + ' ' + t('images'));
}

function setFavorites(favorites) {
  S.favorites = favorites;
  favoriteById = new Map(favorites.map(item => [item.id, item]));
}

function isFav(id) { return favoriteById.has(id); }
function customName(item) { return favoriteById.get(item.id)?.customName || ''; }

function paintItemTitle(element, item) {
  const name = customName(item);
  element.textContent = name || item.title;
  element.classList.toggle('has-custom-name', Boolean(name));
  element.title = name;
}

function paintDetailFavorite() {
  const favorited = isFav(S.current.id);
  $('#btn-fav').textContent = t(favorited ? 'savedOn' : 'save');
  $('#btn-rename-favorite').hidden = !favorited;
  paintItemTitle($('#detail-title'), S.current);
}

function updateFavorites(favorites, id) {
  setFavorites(favorites);
  const card = cardsById.get(id);
  if (card) updateCard(card, cardItems.get(card));
  if (S.current?.id === id) paintDetailFavorite();
  if (S.scope === 'saved' || S.query.trim()) renderSearch(false, true);
}

function wallhavenRatingAllowed(item) {
  const rating = ['sfw', 'sketchy', 'nsfw'].indexOf(item.purity || 'sfw');
  return (S.settings.wallhavenPurity || '100')[rating] === '1' && (item.purity !== 'nsfw' || S.credentials.wallhaven);
}

function matchesFilters(item, defaultTone, saved = false, ignoreSize = false) {
  if (item.source === 'wallhaven' && !wallhavenRatingAllowed(item)) return false;
  if (!wallpaperSearch.matchesAnimeStyle(item, characterStyle(), S.genre, saved)) return false;
  if (!wallpaperSearch.matchesGenre(item, S.genre)) return false;
  if (!wallpaperSearch.matchesTone(item, S.tone, defaultTone)) return false;
  if (ignoreSize) return true;
  if (S.ratio !== 'any') {
    const itemRatio = (item.width && item.height) ? ratioOf(item.width, item.height) : item.ratio;
    if (!wallpaperSearch.matchesBucket(S.ratio, itemRatio)) return false;
  }
  if (!wallpaperSearch.matchesBucket(S.resolution, wallpaperSearch.resolutionTier(item))) return false;
  return true;
}

function scopedItems(ignoreSize) {
  const archive = S.scope === 'saved' ? S.favorites : S.scope === 'history' ? S.history : null;
  const browseItems = wallhavenBrowseFeeds.get(wallhavenBrowseKey(true))?.items;
  const loaded = !onlineItems.size ? browseItems : !browseItems?.size || browseItems === onlineItems
    ? onlineItems : new Map([...browseItems, ...onlineItems]);
  const items = archive ? archive.map(item => {
    const current = indexedItems.get(item.id);
    if (!current || item.genres?.some(genre => wallpaperSearch.normalizeGenre(genre) === S.genre)) return item;
    return wallpaperSearch.index(current).style === 'unknown' ? item : current;
  })
    : loaded?.size
      ? S.items.map(item => loaded.get(item.id) || item).concat([...loaded.values()].filter(item => !indexedItems.has(item.id)))
      : S.items;
  let candidates = items;
  if (!archive && S.query.trim()) {
    const words = wallpaperSearch.terms(S.query);
    const saved = S.favorites.filter(item => wallpaperSearch.favoriteMatches(item, words));
    if (saved.length) {
      const merged = new Map(items.map(item => [item.id, item]));
      for (const item of saved) merged.set(item.id, item);
      candidates = [...merged.values()];
    }
  }
  return candidates.filter(item => matchesFilters(item, 'neutral', S.scope === 'saved' || favoriteById.get(item.id) === item, ignoreSize));
}

let illustrationQuery = null;
function characterStyle() { return S.animeOnly || (illustrationQuery !== null && illustrationQuery === S.query); }
function favoriteQuery() {
  const words = wallpaperSearch.terms(S.query);
  return S.favorites.some(item => wallpaperSearch.favoriteNameMatches(item, words));
}
function selectedCharacterIntent() {
  if (favoriteQuery()) return null;
  const meta = S.aiResults ? S.aiMeta : onlineMeta;
  if (meta?.identity) return meta.identity;
  if (meta?.genericQuery || meta?.characterStatus === 'characterUnavailable') return null;
  const intent = wallpaperSearch.characterQuery(S.query, characterStyle() ? 'anime' : S.genre);
  return characterStyle() || intent?.id && !intent.pending ? intent : null;
}
function characterNotice() {
  const intent = selectedCharacterIntent();
  if (!intent) return '';
  if (intent.pending) return 'characterPending';
  if (!characterStyle()) return 'characterPhoto';
  return '';
}

function collectFiltered(ignoreSize = false) {
  if (!S.aiResults && onlineMeta?.characterStatus === 'characterUnavailable' && !onlineMeta.identity) return [];
  const intent = selectedCharacterIntent();
  if (intent && (intent.pending || !characterStyle())) return [];
  if (S.aiResults) {
    const inScope = item => S.scope === 'all' || (S.scope === 'saved' ? isFav(item.id) : S.history.some(i => i.id === item.id));
    const filtered = S.aiResults.filter(item => inScope(item) && matchesFilters(item, undefined, false, ignoreSize) && (!intent || wallpaperSearch.matchesCharacter(item, intent)));
    if (S.aiSortActive && S.sort === 'popular') filtered.sort(wallpaperSearch.comparePopularity);
    else if (S.aiSortActive && S.sort === 'newest') filtered.sort(wallpaperSearch.compareDate);
    return filtered;
  }
  const words = wallpaperSearch.terms(S.query);
  const filtered = scopedItems(ignoreSize).filter(item => intent ? wallpaperSearch.matchesCharacter(item, intent, customName(item)) :
    !words.length || (S.scope === 'all' && onlineItems.has(item.id)) ||
    wallpaperSearch.matches(wallpaperSearch.indexWithName(item, customName(item)), words));
  if (S.sort === 'popular') filtered.sort(wallpaperSearch.comparePopularity);
  else if (S.sort === 'newest') filtered.sort(wallpaperSearch.compareDate);
  else if (S.scope === 'all' && S.genre !== 'all') {
    filtered.sort((left, right) => wallpaperSearch.compareGenre(left, right, S.genre, !words.length));
  }
  return filtered;
}

function applyFilters() {
  $('#paper-image').hidden = Boolean(selectedCharacterIntent());
  S.filtered = collectFiltered();
}

function paintSizeHint() {
  if (S.filtered.length || S.ratio === 'any' && S.resolution === 'any' ||
      S.aiBusy || onlineStatus === 'searchLoading') return;
  const count = new Set(collectFiltered(true).map(item => item.id)).size;
  if (!count) return;
  const labels = [[RATIOS, S.ratio], [RESOLUTIONS, S.resolution]].filter(([, v]) => v !== 'any')
    .map(([options, v]) => wallpaperSearch.selectedBuckets(v).map(id => options.find(([key]) => key === id)?.[1]).join(' / '));
  const empty = $('#empty-state span');
  const link = document.createElement('a');
  link.href = '#';
  link.style.color = 'inherit';
  link.textContent = t('clearSize').replace('{n}', String(count));
  link.addEventListener('click', event => {
    event.preventDefault();
    const feed = wallhavenBrowseFeeds.get(wallhavenBrowseKey(true));
    if (feed?.items) {
      const visible = collectFiltered(true).filter(i => feed.items.has(i.id));
      onlineItems = new Map([...visible.map(i => [i.id, i]), ...onlineItems]);
    }
    S.ratio = S.resolution = 'any';
    onlineSearchKey = '';
    onlineRequest++;
    wallhavenNextSearchPage = undefined;
    onlineStatus = '';
    if (S.aiMeta?.excludedBySize?.length && S.aiResults) {
      const channels = S.aiMeta.channels?.map(c => ({ ...c, count: S.aiResults.filter(i => i.source === c.name.toLowerCase()).length }));
      S.aiMeta = { ...S.aiMeta, items: S.aiResults, excludedBySize: [], channels };
      paintAiBanner();
    }
    persistFilters();
    buildFilters();
    renderSearch();
  });
  empty.textContent = labels.join(' · ') + ' · ';
  empty.appendChild(link);
}

function renderSearch(append = false, preservePosition = append) {
  const previous = S.filtered;
  applyFilters();
  if (append && previous.length && (S.sort === 'relevance' || $('#grid').scrollTop > 0)) {
    const positions = new Map(previous.map((item, position) => [item.id, position]));
    S.filtered.sort((left, right) => (positions.get(left.id) ?? previous.length) - (positions.get(right.id) ?? previous.length));
  }
  const samePrefix = previous.every((item, index) => {
    const next = S.filtered[index];
    return item === next || (item.id === next?.id && cardAspect(item) === cardAspect(next));
  });
  if (!samePrefix || previous.length !== S.filtered.length) render(append && samePrefix ? previous.length : 0, preservePosition);
  else {
    paintVisibleCards();
    paintSearchCount();
  }
}

function paintSearchCount() {
  $('#btn-character-style').hidden = characterNotice() !== 'characterPhoto';
  if (S.aiResults) {
    $('#search-result').textContent = `${pad(S.filtered.length)} / ${pad(S.aiResults.length)}`;
    $('#search-result').title = '';
    $('#btn-wallhaven-more').hidden = true;
    $('#btn-wallhaven-auto').hidden = true;
    $('#empty-state span').textContent = t(aiStatus() || 'searchEmpty');
    paintSizeHint();
    paintBackToTop();
    return;
  }
  const additional = [...onlineItems.keys()].filter(id => !indexedItems.has(id)).length;
  const count = `${pad(S.filtered.length)} / ${pad(Math.max(S.items.length + additional, S.filtered.length))}`;
  $('#search-result').textContent = [illustrationQuery === S.query && t('characterActive'), onlineStatus && t(onlineStatus), searchReason(onlineMeta), count].filter(Boolean).join(' · ');
  $('#search-result').title = issueDetails(onlineMeta);
  paintWallhavenMore();
  paintBackToTop();
  queueWallhavenAutoLoad();
}

function paintBackToTop() {
  const grid = $('#grid');
  $('#btn-back-to-top').hidden = grid.scrollTop <= grid.clientHeight;
  paintGridProgress();
}

function paintGridProgress() {
  const track = $('#grid-progress');
  const thumb = $('#grid-progress-thumb');
  const grid = $('#grid');
  if (!track || !thumb || !grid) return;
  const maxScroll = grid.scrollHeight - grid.clientHeight;
  const visible = maxScroll > 40 && S.filtered.length > 0;
  track.classList.toggle('is-visible', visible);
  if (!visible) return;
  const ratio = Math.max(0.08, Math.min(1, grid.clientHeight / grid.scrollHeight));
  const progress = Math.max(0, Math.min(1, grid.scrollTop / maxScroll));
  const thumbPct = ratio * 100;
  thumb.style.height = thumbPct + '%';
  thumb.style.top = (progress * (100 - thumbPct)) + '%';
}

function backToTop() {
  $('#grid').scrollTop = 0;
  if (S.sort !== 'relevance') renderSearch();
}

/* ---------------- grid ---------------- */
function gridAnchor(grid) {
  const top = grid.scrollTop;
  if (!top) return null;
  let visible;
  for (const card of grid.children) {
    const box = cardBoxes.get(card);
    if (!box || box.y + box.height <= top || box.y >= top + grid.clientHeight) continue;
    if (!visible || Math.abs(box.y - top) < Math.abs(visible.y - top)) visible = { id: card.dataset.id, y: box.y };
  }
  return { top, id: visible?.id, offset: visible ? top - visible.y : 0 };
}

function cardAspect(item, fallback = 16 / 9) {
  const original = !item.sizeFromThumb && item.width / item.height;
  if (Number.isFinite(original) && original > 0) return original;
  const thumbnail = item.thumbWidth / item.thumbHeight;
  return Number.isFinite(thumbnail) && thumbnail > 0 ? thumbnail : fallback;
}

function hasSimilarNeighbors(items, index, ratio) {
  const start = Math.max(0, index - 2);
  const group = items.slice(start, start + 3);
  return ratio >= 1 && group.length === 3 &&
    group.every(item => Math.abs(cardAspect(item, 0) / ratio - 1) < 0.08);
}

function layoutCards(anchor, appendFrom = 0, animate = false) {
  const grid = $('#grid');
  const style = getComputedStyle(grid);
  const gap = parseFloat(style.columnGap) || 0;
  const width = (grid.clientWidth - (parseFloat(style.paddingRight) || 0) - gap * 2) / 3;
  if (width <= 0) return;
  const items = S.filtered;
  if (appendFrom < 3 || galleryLayout?.count !== appendFrom || galleryLayout.width !== width || galleryLayout.gap !== gap) {
    galleryLayout = { count: 0, width, gap, columns: [0, 0, 0], lanes: [[], [], []], boxes: new Map(),
      nextFeatureIndex: 0, featureColumn: 0 };
  }
  const { columns, lanes, boxes } = galleryLayout;
  let { nextFeatureIndex, featureColumn } = galleryLayout;
  for (let index = galleryLayout.count; index < items.length; index++) {
    const item = items[index];
    const ratio = cardAspect(item);
    let y = Math.min(...columns);
    let column = columns.indexOf(y), span = 1;
    // Break up runs of similarly proportioned images without creating a hole in the shorter column.
    if (ratio >= 2.3 || (index >= nextFeatureIndex && hasSimilarNeighbors(items, index, ratio))) {
      for (const i of [featureColumn, 1 - featureColumn]) {
        const landing = Math.max(columns[i], columns[i + 1]);
        if (landing > y + gap) continue;
        column = i;
        y = landing;
        span = 2;
        nextFeatureIndex = index + 7;
        featureColumn = 1 - i;
        break;
      }
    }
    const x = column * (width + gap);
    const cardWidth = width * span + gap * (span - 1);
    const height = cardWidth / ratio;
    const box = { index, x, y, width: cardWidth, height };
    boxes.set(item.id, box);
    lanes[column].push(box);
    columns.fill(y + height + gap, column, column + span);
  }
  const contentHeight = Math.max(0, Math.max(...columns) - gap);
  Object.assign(galleryLayout, { count: items.length, nextFeatureIndex, featureColumn });
  grid.style.setProperty('--cards-height', contentHeight + 'px');
  if (anchor) {
    const box = boxes.get(anchor.id);
    grid.scrollTop = box ? box.y + anchor.offset : anchor.top;
  }
  paintVisibleCards(animate);
}

function queueGridLayout() {
  if (gridLayoutFrame) return;
  gridLayoutFrame = requestAnimationFrame(() => {
    gridLayoutFrame = 0;
    layoutCards(gridAnchor($('#grid')));
    paintBackToTop();
    queueWallhavenAutoLoad();
  });
}

function render(appendFrom = 0, preservePosition = false) {
  const grid = $('#grid');
  const anchor = !appendFrom && preservePosition ? gridAnchor(grid) : null;
  $('#empty-state').classList.toggle('is-on', !S.filtered.length);
  layoutCards(anchor, appendFrom, !reducedMotion.matches && !appendFrom && !preservePosition);
  paintSearchCount();
}

function paintVisibleCards(allowStagger = false) {
  if (!galleryLayout) return;
  const grid = $('#grid');
  const list = S.filtered;
  const top = grid.scrollTop - 600, bottom = top + grid.clientHeight + 1200;
  const visible = [];
  for (const lane of galleryLayout.lanes) {
    let low = 0, high = lane.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (lane[mid].y + lane[mid].height < top) low = mid + 1;
      else high = mid;
    }
    for (let i = low; i < lane.length && lane[i].y <= bottom; i++) visible.push(lane[i]);
  }
  visible.sort((a, b) => a.index - b.index);
  const keep = new Set(visible.map(box => list[box.index].id));
  for (const [id, card] of cardsById) {
    if (keep.has(id)) continue;
    io.unobserve(card);
    card.remove();
    cardsById.delete(id);
  }
  let cursor = grid.firstElementChild;
  let staggerSlot = 0;
  for (const box of visible) {
    const item = list[box.index];
    let card = cardsById.get(item.id);
    if (!card) {
      card = document.createElement('article');
      card.className = 'card';
      card.dataset.id = item.id;
      card.innerHTML = '<img alt="" data-state="idle"><span class="card-fav">◆</span>' +
        '<span class="card-fallback"></span><div class="card-caption"><div class="card-title"></div></div>';
      card.addEventListener('click', () => {
        clearTimeout(hoverPaperTimer);
        openDetail(cardItems.get(card), card);
      });
      card.addEventListener('pointerenter', () => {
        clearTimeout(hoverPaperTimer);
        hoverPaperTimer = setTimeout(() => {
          const hovered = cardItems.get(card);
          const url = hovered && thumbOf(hovered);
          if (url && !$('#detail').classList.contains('is-open')) setPaper(url, true);
        }, 380);
      });
      card.addEventListener('pointerleave', () => {
        clearTimeout(hoverPaperTimer);
      });
      if (allowStagger && staggerSlot < 15) {
        card.style.setProperty('--enter-delay', (staggerSlot * 26) + 'ms');
        card.classList.add('is-entering');
        card.addEventListener('animationend', () => card.classList.remove('is-entering'), { once: true });
        staggerSlot++;
      }
      cardsById.set(item.id, card);
      io.observe(card);
    }
    if (cardItems.get(card) !== item) updateCard(card, item);
    if (cardBoxes.get(card) !== box) {
      cardBoxes.set(card, box);
      Object.assign(card.style, { left: box.x + 'px', top: box.y + 'px', width: box.width + 'px', height: box.height + 'px' });
    }
    if (card === cursor) cursor = cursor.nextElementSibling;
    else grid.insertBefore(card, cursor);
  }
}
function updateCard(card, item) {
  const previous = cardItems.get(card);
  cardItems.set(card, item);
  if (previous && cardAspect(previous) !== cardAspect(item)) queueGridLayout();
  card.classList.toggle('is-fav', isFav(item.id));
  paintItemTitle(card.querySelector('.card-title'), item);
  card.querySelector('.card-fallback').textContent = t('imageUnavailable');
  if (previous && thumbOf(previous) !== thumbOf(item)) {
    const image = card.querySelector('img');
    image.onload = image.onerror = null;
    image.removeAttribute('src');
    image.classList.remove('is-loaded');
    image.dataset.state = 'idle';
    delete image.dataset.retried;
    card.classList.remove('is-broken');
    io.observe(card);
  }
}
function thumbOf(item) {
  const url = item.thumbUrl || item.fullUrl || '';
  // Older favorites and cached pages can still contain the cropped variants.
  if (item.source === 'wallhaven') return url.replace(/^https:\/\/th\.wallhaven\.cc\/(?:small|lg)\//, 'https://th.wallhaven.cc/orig/');
  if (item.source === 'bing') return url.replace(/_400x240\.jpg(?=\?|$)/i, '_640x360.jpg');
  return url;
}

function loadCardImage(card) {
  const img = card.querySelector('img');
  if (!img || img.dataset.state !== 'idle') return;
  const item = cardItems.get(card);
  if (!item) return;
  const first = thumbOf(item);
  img.dataset.state = 'loading';
  img.onload = () => {
    img.classList.add('is-loaded'); img.dataset.state = 'done';
    // A 480px proxy thumbnail is NOT the original resolution. Never let it
    // overwrite real dimensions, and never use it to fake a resolution bucket.
    const current = cardItems.get(card);
    if (current && img.naturalWidth) {
      const previousAspect = cardAspect(current);
      current.thumbWidth = img.naturalWidth;
      current.thumbHeight = img.naturalHeight;
      if (!current.width || !current.height) current.sizeFromThumb = true;
      if (!current.ratio) current.ratio = ratioOf(current.thumbWidth, current.thumbHeight);
      if (cardAspect(current) !== previousAspect) queueGridLayout();
    }
    if (current) sampleTone(current, img);
  };
  img.onerror = () => {
    if (!img.dataset.retried && item.fullUrl && item.fullUrl !== first) {
      img.dataset.retried = '1'; img.src = item.fullUrl; return;
    }
    img.dataset.state = 'error'; card.classList.add('is-broken');
  };
  img.src = first;
}
function sampleTone(item, img) {
  try {
    const c = document.createElement('canvas'); c.width = 12; c.height = 12;
    const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0, 12, 12);
    const d = ctx.getImageData(0, 0, 12, 12).data;
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
    r /= n; g /= n; b /= n;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    if (max - min < 22) item.tone = 'mono';
    else if (g > r + 12 && g > b + 6) item.tone = 'green';
    else if (r > b + 14) item.tone = 'warm';
    else item.tone = 'cool';
  } catch (e) { /* cross-origin tainted: keep filename-derived tone */ }
}

/* ---------------- detail sheet ---------------- */
function buildModes() {
  const box = $('#mode-scale');
  box.innerHTML = '';
  const slider = document.createElement('div');
  slider.className = 'mode-slider';
  slider.style.width = `${100 / MODES.length}%`;
  box.appendChild(slider);

  for (const [value, labelKey, noteKey] of MODES) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'mode';
    el.dataset.value = value;
    el.textContent = t(labelKey);
    el.addEventListener('click', () => {
      if (S.lockScreen) S.lockStyle = value;
      else {
        S.style = value;
        if (value === 'span' && !targetDisconnected) S.monitorId = null;
        api.setSettings({ style: value });
        if (value === 'span') confirmDisplays(true);
      }
      paintModeSelection();
      paintPreview();
      paintSide();
      toast(t(noteKey));
    });
    box.appendChild(el);
  }
  paintModeSelection();
}

function previewStyle() {
  if (!S.lockScreen) return S.style;
  return S.lockStyle || (S.style === 'span' ? 'fill' : S.style);
}

function paintModeSelection() {
  const style = previewStyle();
  const index = Math.max(0, MODES.findIndex(([value]) => value === style));
  $('#mode-scale .mode-slider').style.transform = 'translate3d(' + (index * 100) + '%, 0, 0)';
  for (const button of $('#mode-scale').querySelectorAll('.mode')) {
    const selected = button.dataset.value === style;
    button.classList.toggle('is-active', selected);
    button.setAttribute('aria-pressed', String(selected));
    button.disabled = (S.lockScreen || targetDisconnected) && button.dataset.value === 'span';
  }
}

async function confirmDisplays(force = false) {
  const query = displayQuery = {};
  const snapshot = desktopRecovery;
  displayState = 'pending';
  paintPreview();
  paintSide();
  let status;
  try { status = await api.readStatus(force); }
  catch (error) { status = { ok: false, error: error.message }; }
  if (displayQuery !== query) return;
  displayQuery = null;
  if (snapshot === desktopRecovery && status) updateRecovery(status);
  // Main publishes a status before replying and returns null for superseded reads.
  // An intervening failure or conflicting notification cannot confirm this frame.
  if ('notice' in query) {
    if (status?.ok === false && query.notice?.ok) {
      receiveDisplays(status);
      return;
    }
    if (status && query.notice?.ok && !sameDisplays(activeDisplays(status), activeDisplays(query.notice))) {
      receiveDisplays(null);
      return;
    }
    status = query.notice;
  }
  receiveDisplays(status);
}

function activeDisplays(status) {
  return status?.ok && Array.isArray(status.monitors) ? status.monitors.filter(m => m?.active) : [];
}

function sameDisplays(left, right) {
  return left.length === right.length && left.every((m, i) =>
    ['id', 'index', 'x', 'y', 'width', 'height'].every(key => m[key] === right[i][key]));
}

function validDisplays(active) {
  return active.length > 0 && active.every(m => typeof m.id === 'string' && m.id &&
    [m.x, m.y, m.width, m.height].every(Number.isFinite) && m.width > 0 && m.height > 0) &&
    new Set(active.map(m => m.id)).size === active.length;
}

function invalidateDisplaySelection(revision) {
  if (!(revision > removalRevision)) return;
  removalRevision = revision;
  displayQuery = null;
  displayState = 'pending';
  if (S.monitorId != null) targetDisconnected = true;
  cancelPreviewGesture();
  paintModeSelection();
  paintPreview();
  paintSide();
}

function receiveDisplays(status) {
  if (status && (status.removalRevision ?? 0) < removalRevision) return;
  invalidateDisplaySelection(status?.removalRevision);
  const active = activeDisplays(status);
  const valid = validDisplays(active);
  S.status = status;
  const sameLayout = valid && sameDisplays(active, S.monitors);
  const wasReady = displayState === 'ready';
  displayState = valid ? 'ready' : 'failed';
  if (!sameLayout) S.monitors = valid ? active : [];
  if (valid && S.monitorId != null && !S.monitors.some(m => m.id === S.monitorId)) targetDisconnected = true;
  const primary = S.monitors.find(m => m.x === 0 && m.y === 0) || S.monitors[0];
  if (primary && updateStageAspect(primary.width / primary.height)) layout();
  if (!sameLayout || !wasReady) {
    cancelPreviewGesture();
    paintModeSelection();
    paintPreview();
    paintSide();
  }
  paintEngineStatus();
}

function previewMonitors() {
  return S.monitors.filter(m => m.active && m.width > 0 && m.height > 0);
}

function applyMonitorId() {
  return S.lockScreen || S.style === 'span' ? null : S.monitorId;
}

function previewMonitor() {
  if (targetDisconnected || displayState !== 'ready') return null;
  const monitors = previewMonitors();
  const primary = monitors.find(m => m.x === 0 && m.y === 0) || monitors[0];
  if (S.lockScreen) return primary;
  const id = applyMonitorId() ?? previewDisplayId;
  return monitors.find(m => m.id === id) || primary;
}

function previewReady() {
  return Boolean(S.current && S.previewImage?.url && previewLayout && !previewTurn &&
    previewLayout.preview === S.previewImage && previewLayout.monitor === previewMonitor() &&
    previewLayout.style === previewStyle() && !S.previewImage.matchingFrame && (!needsSourceSize() || S.previewImage.sourceSize));
}

function paintApplyControls() {
  $('#apply-bar').disabled = S.busy || S.pendingRecovery || !previewReady();
  $('#btn-export-framed').disabled = !previewReady() || !previewMonitor();
}

let importedFrames = new Map();
function storedFraming(id) {
  try {
    const framing = JSON.parse(localStorage.getItem(FRAMING_KEY_PREFIX + id));
    if (framing && framing.zoom >= MIN_PREVIEW_ZOOM && framing.zoom <= MAX_PREVIEW_ZOOM &&
        [framing.zoom, framing.x, framing.y].every(Number.isFinite)) return framing;
  } catch (e) { /* invalid or unavailable local storage */ }
  return null;
}

function readFraming(item, asset) {
  const key = frameOwnerKey(item.source === 'local' ? { asset } : { source: item.source, sourceId: item.sourceId || item.id });
  for (const frame of [storedFraming(item.id), importedFrames.get(item.id)]) {
    if (frame && (!frame.owner || frameOwnerKey(frame.owner) === key)) return frame;
  }
  if (key) for (const frame of importedFrames.values()) {
    if (frameOwnerKey(frame.owner) === key) return frame;
  }
  return DEFAULT_FRAMING;
}

function stopFramingAnimation() {
  if (framingRaf) {
    cancelAnimationFrame(framingRaf);
    framingRaf = 0;
  }
  framingLastTs = 0;
}

function flushFraming() {
  stopFramingAnimation();
  S.framing = { ...targetFraming };
  applyFramingFrame();
}

async function saveFraming(reset = false) {
  if (!S.current || !S.previewImage?.url) return;
  if (!reset) flushFraming();
  const item = S.current, preview = S.previewImage;
  const operation = (preview.framingOperation || 0) + 1;
  preview.framingOperation = operation;
  const currentOperation = () => S.previewImage === preview && preview.framingOperation === operation;
  const key = FRAMING_KEY_PREFIX + item.id;
  const { zoom, x, y } = S.framing;
  try {
    const asset = item.source === 'local' ? await api.localFramingAsset(item.id, item.localPath) : null;
    if (!currentOperation()) return;
    if (item.source === 'local' && !asset) throw new Error('Missing local asset');
    const owner = asset ? { asset } : { source: item.source, sourceId: item.sourceId || item.id };
    const defaults = reset || (zoom === 1 && x === 0 && y === 0);
    const overridesImport = importedFrames.has(item.id) || [...importedFrames.values()].some(frame =>
      frame.owner && frameOwnerKey(frame.owner) === frameOwnerKey(owner));
    if (defaults && !overridesImport) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify({ ...(defaults ? DEFAULT_FRAMING : { zoom, x, y }),
      ...(frameOwnerKey(owner) && { owner }) }));
  } catch (e) {
    if (currentOperation()) toast(t('saveFailed'));
    return;
  }
  if (reset) {
    stopFramingAnimation();
    S.framing = { ...DEFAULT_FRAMING };
    targetFraming = { ...DEFAULT_FRAMING };
    applyFramingFrame();
  }
  toast(t(reset ? 'framingReset' : 'framingSaved'));
}

function isDefaultFraming(f = S.framing) {
  return Math.abs((f.zoom ?? 1) - 1) < 0.005 && Math.abs(f.x ?? 0) < 0.002 && Math.abs(f.y ?? 0) < 0.002;
}

function applyFramingFrame() {
  const { zoom, x, y } = S.framing;
  if (previewLayout) {
    const { image, bounds, frame, style, monitor, scale, element } = previewLayout;
    const placed = imagePlacement(image, bounds, style, { zoom, x, y }, frame);
    const tx = (placed.x - monitor.x) * scale;
    const ty = (placed.y - monitor.y) * scale;
    if (placed.tile) {
      const ctx = element.getContext('2d');
      const sx = placed.width * scale / image.element.naturalWidth;
      const sy = placed.height * scale / image.element.naturalHeight;
      const dx = element.width / (monitor.width * scale);
      const dy = element.height / (monitor.height * scale);
      ctx.resetTransform();
      ctx.clearRect(0, 0, element.width, element.height);
      ctx.setTransform(sx * dx, 0, 0, sy * dy, tx * dx, ty * dy);
      ctx.fillRect(-tx / sx, -ty / sy, monitor.width * scale / sx, monitor.height * scale / sy);
    } else {
      element.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${zoom})`;
    }
  }
  const pct = Math.round(zoom * 100);
  if (pct !== lastHudZoom) {
    lastHudZoom = pct;
    const hud = $('#framing-hud');
    if (hud) hud.textContent = `${t('framingHudZoom')} ${pct}%`;
  }
  const muted = isDefaultFraming(S.framing);
  $('#btn-save-framing')?.classList.toggle('is-muted', muted);
  $('#btn-reset-framing')?.classList.toggle('is-muted', muted);
}

function stepFramingAnimation(ts) {
  framingRaf = 0;
  const dt = framingLastTs ? Math.min(0.05, Math.max(0.001, (ts - framingLastTs) / 1000)) : 0.016;
  framingLastTs = ts;
  const alpha = 1 - Math.exp(-22 * dt);
  const dz = targetFraming.zoom - S.framing.zoom;
  const dx = targetFraming.x - S.framing.x;
  const dy = targetFraming.y - S.framing.y;
  if (reducedMotion.matches || (Math.abs(dz) < 0.0005 && Math.abs(dx) < 0.0002 && Math.abs(dy) < 0.0002)) {
    S.framing = { ...targetFraming };
    framingLastTs = 0;
    applyFramingFrame();
    return;
  }
  S.framing = {
    zoom: S.framing.zoom + dz * alpha,
    x: S.framing.x + dx * alpha,
    y: S.framing.y + dy * alpha
  };
  applyFramingFrame();
  framingRaf = requestAnimationFrame(stepFramingAnimation);
}

function setTargetFraming(next, immediate = false) {
  targetFraming = { zoom: next.zoom, x: next.x, y: next.y };
  if (immediate) S.framing = { ...targetFraming };
  if (!framingRaf) {
    framingLastTs = 0;
    framingRaf = requestAnimationFrame(stepFramingAnimation);
  }
}

function paintFraming() {
  stopFramingAnimation();
  targetFraming = { ...S.framing };
  applyFramingFrame();
}

function clearPreviewTurn() {
  if (!previewTurn) return;
  previewTurn.enter?.cancel();
  previewTurn.exit?.cancel();
  previewTurn.previous.remove();
  previewTurn = null;
  paintApplyControls();
}

function preparePreviewTurn(direction) {
  const current = $('#detail-preview');
  const visible = current.childElementCount ? current : previewTurn?.previous;
  const previous = visible?.cloneNode(true);
  clearPreviewTurn();
  if (!previous) return;
  // cloneNode copies canvas elements and their dimensions, but leaves their bitmaps blank.
  const clonedCanvases = previous.querySelectorAll('canvas');
  visible.querySelectorAll('canvas').forEach((srcCanvas, index) => {
    if (!srcCanvas.width || !srcCanvas.height) return;
    const destCanvas = clonedCanvases[index];
    if (destCanvas.width !== srcCanvas.width) destCanvas.width = srcCanvas.width;
    if (destCanvas.height !== srcCanvas.height) destCanvas.height = srcCanvas.height;
    destCanvas.getContext('2d').drawImage(srcCanvas, 0, 0);
  });
  previous.removeAttribute('id');
  previous.style.transition = 'none';
  previous.style.transform = 'none';
  previous.classList.add('is-outgoing');
  current.before(previous);
  previewTurn = { previous, direction };
}

function playPreviewTurn(current) {
  const turn = previewTurn;
  if (!turn || turn.enter) return;
  if (reducedMotion.matches) {
    clearPreviewTurn();
    return;
  }

  const distance = 12 * turn.direction;
  const timing = { duration: 340, easing: 'cubic-bezier(.22,1,.36,1)' };
  turn.exit = turn.previous.animate([
    { transform: 'translateY(0) scale(1)', opacity: 1 },
    { transform: `translateY(${-distance}%) scale(.97)`, opacity: 0 }
  ], timing);
  turn.enter = current.animate([
    { transform: `translateY(${distance}%) scale(1.025)`, opacity: 0 },
    { transform: 'translateY(0) scale(1)', opacity: 1 }
  ], timing);
  turn.enter.onfinish = () => {
    if (previewTurn === turn) clearPreviewTurn();
  };
}

function needsSourceSize() {
  return ['center', 'tile'].includes(previewStyle());
}

async function measurePreview(preview) {
  preview.measuring = true;
  try {
    const size = await api.measureWallpaperSource(S.current);
    if (size?.ok && [size.width, size.height].every(n => Number.isSafeInteger(n) && n > 0)) {
      preview.sourceSize = { width: size.width, height: size.height };
    } else {
      preview.measureFailed = true;
    }
  } catch {
    preview.measureFailed = true;
  } finally {
    preview.measuring = false;
    if (S.previewImage === preview) {
      $('#detail-tags').textContent = detailMetadata(S.current);
      paintPreview();
    }
  }
}

function paintPreview() {
  const previewImage = S.previewImage;
  const preview = $('#detail-preview');
  const previewW = preview.clientWidth || stageW;
  const previewH = preview.clientHeight || stageH;
  if (!previewImage) return;
  const measure = needsSourceSize() && !previewImage.sourceSize;
  if (measure && !previewImage.measuring && !previewImage.measureFailed) measurePreview(previewImage);
  paintPreviewStatus();
  const monitor = previewMonitor();
  if (!monitor || measure) {
    if (targetDisconnected) clearPreviewTurn();
    previewLayout = null;
    if (previewImage.element) {
      const element = previewImage.element;
      element.className = 'preview-original';
      element.removeAttribute('style');
      preview.replaceChildren(element);
      playPreviewTurn(preview);
    } else {
      preview.replaceChildren();
    }
    paintApplyControls();
    return;
  }
  if (!previewImage.url || !previewW || !previewH) return;
  const image = { ...previewImage, ...previewImage.sourceSize };
  const style = previewStyle();
  const monitors = previewMonitors();
  const bounds = style === 'span' && monitors.length ? monitorBounds(monitors) : monitor;
  // Compose in the same physical coordinate space as the desktop writer, then show this screen's crop.
  const frame = framingViewport(bounds, previewW, previewH);
  const view = framingViewport(monitor, previewW, previewH);
  const scale = view.scale;
  const placement = imagePlacement(image, bounds, style, DEFAULT_FRAMING, frame);
  const layer = document.createElement('div');
  layer.className = 'preview-monitor';
  Object.assign(layer.style, {
    left: (monitor.x - view.x) * scale + 'px', top: (monitor.y - view.y) * scale + 'px',
    width: monitor.width * scale + 'px', height: monitor.height * scale + 'px'
  });
  const element = placement.tile ? document.createElement('canvas') : previewImage.element;
  if (placement.tile) {
    element.className = 'preview-tile';
    element.width = Math.max(1, Math.round(monitor.width * scale * devicePixelRatio));
    element.height = Math.max(1, Math.round(monitor.height * scale * devicePixelRatio));
    element.getContext('2d').fillStyle = element.getContext('2d').createPattern(image.element, 'repeat');
  } else {
    element.className = 'preview-img';
    element.alt = '';
    element.style.width = placement.width * scale + 'px';
    element.style.height = placement.height * scale + 'px';
  }
  const thirds = document.createElement('div');
  thirds.className = 'preview-grid-thirds';
  layer.append(element, thirds);
  preview.replaceChildren(layer);
  previewLayout = { width: previewW, height: previewH, preview: previewImage, image, bounds, frame, view, style, monitor, scale, element };
  lastHudZoom = -1;
  applyFramingFrame();
  playPreviewTurn(preview);
  paintApplyControls();
}

function paintPreviewStatus() {
  const image = S.previewImage;
  let status;
  if (!image.url && !image.pending) status = 'imageUnavailable';
  else if (previewMonitor() && needsSourceSize() && !image.sourceSize) status = image.measureFailed ? 'measureFailed' : 'measuringSource';
  else if (!image.url) status = 'previewLoading';
  $('#preview-status').hidden = !status;
  $('#btn-preview-retry').hidden = !['imageUnavailable', 'measureFailed'].includes(status);
  $('#preview-status span').textContent = status ? t(status) : '';
}

function loadPreviewImage(item) {
  const urls = [...new Set([thumbOf(item), item.fullUrl].filter(Boolean))];
  const preview = S.previewImage = { pending: urls.length };
  previewLayout = null;
  $('#detail-preview').replaceChildren();
  function settle() {
    if (!preview.pending && !preview.url) clearPreviewTurn();
    paintPreviewStatus();
    paintApplyControls();
  }
  settle();
  if (needsSourceSize()) measurePreview(preview);
  for (const url of urls) {
    const original = url === item.fullUrl;
    const img = new Image();
    img.alt = '';
    const fail = () => {
      if (S.previewImage !== preview) return;
      preview.pending--;
      settle();
    };
    img.onerror = fail;
    img.onload = async () => {
      img.onerror = null;
      if (S.previewImage !== preview || preview.original) return;
      try { await img.decode(); } catch { fail(); return; }
      if (S.previewImage !== preview || preview.original) return;
      if (!img.naturalWidth || !img.naturalHeight) { fail(); return; }
      preview.pending--;
      const knownSize = !item.sizeFromThumb && item.width > 0 && item.height > 0;
      if (original && !knownSize && img.naturalWidth && img.naturalHeight) {
        preview.learnedSize = true;
        Object.assign(item, { width: img.naturalWidth, height: img.naturalHeight, sizeFromThumb: false,
          ratio: ratioOf(img.naturalWidth, img.naturalHeight) });
        $('#detail-tags').textContent = detailMetadata(item);
      }
      Object.assign(preview, {
        url: img.src, element: img, original,
        width: !original && knownSize ? item.width : img.naturalWidth,
        height: !original && knownSize ? item.height : img.naturalHeight
      });
      paintPreview();
    };
    img.src = url;
  }
  return preview;
}

function sizeLabel(item) {
  const size = item === S.current && S.previewImage?.sourceSize;
  if (size) return `${size.width}×${size.height}`;
  return item.width && item.height && !item.sizeFromThumb
    ? `${item.width}×${item.height}` : t('unknownSize');
}

function detailMetadata(item) {
  const counts = [['favorites', 'popularityFavorites'], ['views', 'popularityViews']]
    .filter(([key]) => Number.isFinite(item.stats?.[key]))
    .map(([key, label]) => `${t(label)} ${item.stats[key].toLocaleString(lang)}`);
  return [(item.tags || []).slice(0, 8).join(' · '), sizeLabel(item), ...counts].filter(Boolean).join('  /  ');
}

let previewSequence = null;
let similarRequest = 0;
let similarTicket = null;
let wallhavenAccessRevision = 0;

function openSimilar() {
  const dialog = $('#similar-dialog');
  if (!S.current || dialog.open && api.similarCurrent(similarTicket)) return;
  if (!dialog.open) dialog.showModal();
  return refreshSimilar();
}

async function refreshSimilar(extra = previewSequence || S.filtered) {
  const reference = S.current;
  const dialog = $('#similar-dialog');
  const grid = $('#similar-grid');
  const status = $('#similar-status');
  const request = ++similarRequest;
  const ticket = similarTicket = api.beginSimilar();
  grid.replaceChildren();
  if (!ticket) { dialog.close(); return; }
  const current = () => request === similarRequest && dialog.open && api.similarCurrent(ticket);
  status.textContent = t('similarLoading');
  try {
    const found = await api.findSimilar(reference, extra, onlineFilters(), ticket);
    if (!current()) return;
    status.textContent = found.length ? '' : t('similarEmpty');
    const sequence = found.map(row => row.item);
    for (const {item, shared = [], entity, themes = []} of found) {
      const button = document.createElement('button');
      button.type = 'button';
      const img = new Image();
      img.alt = ''; img.loading = 'lazy'; img.src = thumbOf(item);
      const title = document.createElement('span');
      title.textContent = customName(item) || item.title;
      const reason = document.createElement('small');
      const label = evidence => evidence.labels?.[lang] || evidence.name;
      const reasonKey = { character: 'similarCharacter', artist: 'similarArtist', series: 'similarSeries' };
      const topics = themes.length === 1 ? t('similarTopic').replace('{0}', () => label(themes[0])) :
        themes.map(label).join(lang === 'en' ? ' + ' : '＋');
      reason.textContent = [entity && t(reasonKey[entity.kind]).replace('{0}', () => label(entity)), topics]
        .filter(Boolean).join(' · ') || shared.join(' / ');
      button.title = reason.textContent;
      button.append(img, title, reason);
      button.addEventListener('click', () => {
        if (!current()) return;
        dialog.close();
        openDetail(item, cardsById.get(item.id), 0, sequence);
      });
      grid.appendChild(button);
    }
  } catch {
    if (current()) status.textContent = t('searchUnavailable');
  }
}

function receiveWallhavenAccess(access) {
  if (!access || !(access.revision > wallhavenAccessRevision)) return;
  wallhavenAccessRevision = access.revision;
  S.settings.wallhavenPurity = access.mask;
  S.credentials = access.credentials;
  similarRequest++;
  previewSequence = null;
  $('#similar-grid').replaceChildren();
  if (S.current?.source === 'wallhaven' && !wallhavenRatingAllowed(S.current)) {
    closeDetail();
  } else if (S.current && $('#similar-dialog').open) {
    refreshSimilar(S.filtered.filter(item => item.source !== 'wallhaven'));
  }
}

function openDetail(item, card, direction = 0, sequence = null) {
  previewSequence = sequence;
  if (!$('#detail').classList.contains('is-open')) detailReturnFocus = document.activeElement;
  clearTimeout(detailCloseTimer);
  cancelPreviewGesture();
  if (direction && !reducedMotion.matches) preparePreviewTurn(direction);
  else clearPreviewTurn();
  $('#search').blur();
  S.current = item; S.currentCard = card;
  displayState = 'pending';
  stopFramingAnimation();
  const { x, y, zoom } = readFraming(item);
  S.framing = { x, y, zoom };
  targetFraming = { ...S.framing };
  previewLayout = null;
  lastHudZoom = -1;
  const d = $('#detail');
  $('#detail-source').textContent = `${item.sourceLabel || SOURCE_NAMES[item.source] || ''} / ${item.license || ''}`;
  $('#detail-author').textContent = item.author || 'UNKNOWN';
  const list = sequence || S.filtered;
  const idx = list.findIndex(x => x.id === item.id) + 1;
  $('#detail-index').textContent = `${pad(idx)} / ${pad(list.length)}`;
  paintDetailFavorite();
  $('#receipt').textContent = $('#receipt').title = '';
  setApplyRetry(false);
  paintSide();
  toast(`${t('opened')} · ${pad(idx)} / ${pad(list.length)}`);

  const img = $('#detail-preview');
  img.style.transition = 'none';
  const preview = loadPreviewImage(item);
  if (item.source === 'local' && (storedFraming(item.id)?.owner?.asset ||
      [...importedFrames.values()].some(frame => frame.owner?.asset))) {
    preview.matchingFrame = true;
    const initialTarget = targetFraming;
    api.localFramingAsset(item.id, item.localPath).then(asset => {
      if (!asset || S.previewImage !== preview || targetFraming !== initialTarget) return;
      const { x, y, zoom } = readFraming(item, asset);
      setTargetFraming({ x, y, zoom }, true);
    }).catch(() => {}).finally(() => {
      preview.matchingFrame = false;
      if (S.previewImage === preview) paintApplyControls();
    });
  }
  $('#detail-tags').textContent = detailMetadata(item);

  d.classList.remove('is-closing'); d.classList.add('is-open');
  d.setAttribute('aria-hidden', 'false');
  $('#chrome').inert = $('#grid').inert = true;
  confirmDisplays();
  if (!direction) d.focus({ preventScroll: true });
  if (direction || reducedMotion.matches) {
    img.style.transform = 'none';
    return;
  }
  const src = card ? card.querySelector('img') : null;
  const target = $('#detail-visual').getBoundingClientRect();
  if (src && src.complete && src.naturalWidth) {
    const r = src.getBoundingClientRect();
    img.style.transform = `translate(${r.left - target.left}px, ${r.top - target.top}px) scale(${r.width / target.width}, ${r.height / target.height})`;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (S.previewImage !== preview) return;
      img.style.transition = 'transform 680ms cubic-bezier(.76,0,.24,1)';
      img.style.transform = 'translate(0,0) scale(1,1)';
    }));
  } else {
    img.style.transform = 'scale(1.08)';
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (S.previewImage !== preview) return;
      img.style.transition = 'transform 900ms cubic-bezier(.22,1,.36,1)';
      img.style.transform = 'scale(1)';
    }));
  }
}

function closeDetail() {
  const d = $('#detail');
  if (!d.classList.contains('is-open') || d.classList.contains('is-closing')) return;
  cancelPreviewGesture();
  stopFramingAnimation();
  previewLayout = null;
  d.classList.remove('is-framing', 'is-pure');
  clearPreviewTurn();
  const img = $('#detail-preview'); const card = S.currentCard;
  if (!reducedMotion.matches && card && S.previewImage?.url) {
    const src = card.querySelector('img'); const tRect = $('#detail-visual').getBoundingClientRect();
    if (src && src.naturalWidth) {
      const r = src.getBoundingClientRect();
      img.style.transition = 'transform 460ms cubic-bezier(.76,0,.24,1)';
      img.style.transform = `translate(${r.left - tRect.left}px, ${r.top - tRect.top}px) scale(${r.width / tRect.width}, ${r.height / tRect.height})`;
    }
  }
  if (S.previewImage?.learnedSize) {
    applyFilters();
    render(0, true);
  }
  S.previewImage = null;
  previewSequence = null;
  if ($('#similar-dialog').open) $('#similar-dialog').close();
  paintApplyControls();
  toast(t('closed'));
  d.classList.add('is-closing');
  if (reducedMotion.matches) finishDetailClose();
  else detailCloseTimer = setTimeout(finishDetailClose, 460);
}

function finishDetailClose() {
  clearTimeout(detailCloseTimer);
  detailCloseTimer = undefined;
  const d = $('#detail');
  d.classList.remove('is-open', 'is-closing');
  d.setAttribute('aria-hidden', 'true');
  $('#chrome').inert = $('#grid').inert = false;
  S.current = null;
  $('#detail-preview').replaceChildren();
  if (detailReturnFocus?.isConnected) detailReturnFocus.focus({ preventScroll: true });
  detailReturnFocus = null;
  queueWallhavenAutoLoad();
}

function paintSide() {
  const monitors = previewMonitors();
  const selected = monitors.find(m => m.id === applyMonitorId());
  const preview = previewMonitor();
  const label = $('#preview-monitor');
  label.hidden = !preview;
  label.disabled = monitors.length < 2 || S.lockScreen || Boolean(selected) || targetDisconnected;
  if (preview) {
    const ratio = formatAspectLabel(preview.width, preview.height);
    label.textContent = `${t('previewDisplay')} ${pad(preview.index + 1, 2)} · ${preview.width}×${preview.height} · ${ratio}${label.disabled ? '' : ' ›'}`;
    label.title = label.disabled ? label.textContent : t('nextDisplay');
  }
  let target;
  if (displayState === 'failed') target = [t(targetDisconnected ? 'disconnected' : 'displayFailed'), S.status?.error].filter(Boolean).join(' · ');
  else if (targetDisconnected) target = t('disconnected');
  else if (displayState !== 'ready') target = t('confirmDisplays');
  else if (S.lockScreen) target = t('lockScreen');
  else if (monitors.length < 2) target = t('oneDisplay');
  else target = selected ? pad(selected.index + 1, 2) : t('allDisplays');
  $('#btn-monitor').textContent = t('monitor') + ' / ' + target;
  paintApplyControls();
  $('#btn-monitor').classList.toggle('display-error', displayState === 'failed');
  $('#btn-display-retry').hidden = displayState !== 'failed';
  $('#btn-monitor').disabled = displayState !== 'ready';
  const undo = $('#btn-undo-wallpaper');
  const pending = desktopRecovery.kind === 'pending';
  undo.hidden = desktopRecovery.kind === 'damaged' || (!pending && (!S.undoAvailable || S.lockScreen));
  undo.disabled = S.busy;
  undo.dataset.i18n = pending ? 'continueRecovery' : 'undoWallpaper';
  undo.textContent = t(undo.dataset.i18n);
  paintRecoveryControls();
}

function stepDetail(dir) {
  const list = previewSequence || S.filtered;
  if (!S.current || list.length < 2 || $('#detail').classList.contains('is-closing')) return;
  const i = list.findIndex(x => x.id === S.current.id);
  const n = i < 0 ? (dir > 0 ? 0 : list.length - 1) : (i + dir + list.length) % list.length;
  const next = list[n];
  const card = document.querySelector(`.card[data-id="${CSS.escape(next.id)}"]`);
  openDetail(next, card, dir, previewSequence);
  toast(`${dir > 0 ? t('nextItem') : t('prevItem')} · ${pad(n + 1)} / ${pad(list.length)}`);
}

function bindPreviewControls() {
  const detail = $('#detail');
  reducedMotion.addEventListener('change', event => {
    if (!event.matches) return;
    clearPreviewTurn();
    if (detail.classList.contains('is-closing')) finishDetailClose();
  });
  const visual = $('#detail-visual');
  let drag = null, didPan = false, zoomFadeTimer = 0;
  let wheelRectAt = 0;
  let lastWheelAt = -Infinity, wheelTravel = 0, wheelStepped = false;

  const endFraming = () => {
    clearTimeout(zoomFadeTimer);
    zoomFadeTimer = 0;
    detail.classList.remove('is-framing');
  };

  visual.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !e.isPrimary || drag) return;
    didPan = false;
    if (!previewReady()) return;
    flushFraming();
    const rect = visual.getBoundingClientRect();
    const { frame, view } = previewLayout;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, width: rect.width * frame.width / view.width,
      height: rect.height * frame.height / view.height, framing: { ...S.framing } };
    visual.setPointerCapture(e.pointerId);
  });
  visual.addEventListener('pointermove', e => {
    if (drag?.id !== e.pointerId || !S.previewImage?.url) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!didPan && Math.hypot(dx, dy) < 4) return;
    didPan = true;
    visual.classList.add('is-panning');
    detail.classList.add('is-framing');
    setTargetFraming({
      zoom: drag.framing.zoom,
      x: drag.framing.x + dx / drag.width,
      y: drag.framing.y + dy / drag.height
    }, true);
  });
  function releaseDrag() {
    const id = drag?.id;
    drag = null;
    if (id != null && visual.hasPointerCapture(id)) visual.releasePointerCapture(id);
    visual.classList.remove('is-panning');
    endFraming();
  }
  cancelPreviewGesture = () => {
    didPan = true;
    pointerRect = null;
    releaseDrag();
  };
  visual.addEventListener('pointerup', e => { if (drag?.id === e.pointerId) releaseDrag(); });
  for (const event of ['pointercancel', 'lostpointercapture']) {
    visual.addEventListener(event, e => { if (drag?.id === e.pointerId) cancelPreviewGesture(); });
  }
  window.addEventListener('blur', cancelPreviewGesture);
  visual.addEventListener('click', () => {
    if (!didPan) closeDetail();
  });

  detail.addEventListener('wheel', e => {
    e.preventDefault();
    if (drag || !S.current || detail.classList.contains('is-closing')) return;
    if (!pointerRect || e.timeStamp - wheelRectAt > 260) {
      pointerRect = visual.getBoundingClientRect();
      wheelRectAt = e.timeStamp;
    }
    const rect = pointerRect;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1;
    const delta = e.deltaY * unit;
    if (!delta) return;
    if (e.ctrlKey) {
      if (!previewReady()) return;
      const { view, frame } = previewLayout;
      const base = targetFraming;
      const next = Math.max(MIN_PREVIEW_ZOOM, Math.min(MAX_PREVIEW_ZOOM, base.zoom * Math.exp(-0.0018 * delta)));
      const ratio = next / base.zoom;
      const cursorX = (view.x - frame.x + (e.clientX - rect.left) / rect.width * view.width) / frame.width - 0.5;
      const cursorY = (view.y - frame.y + (e.clientY - rect.top) / rect.height * view.height) / frame.height - 0.5;
      detail.classList.add('is-framing');
      clearTimeout(zoomFadeTimer);
      zoomFadeTimer = setTimeout(endFraming, 760);
      setTargetFraming({
        zoom: next,
        x: base.x * ratio + cursorX * (1 - ratio),
        y: base.y * ratio + cursorY * (1 - ratio)
      }, false);
      return;
    }
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (e.timeStamp - lastWheelAt > 180) {
      wheelTravel = 0;
      wheelStepped = false;
    }
    lastWheelAt = e.timeStamp;
    if (wheelStepped) return;
    wheelTravel += delta;
    if (Math.abs(wheelTravel) < 24) return;
    wheelStepped = true;
    stepDetail(Math.sign(wheelTravel));
  }, { passive: false });
  $('#btn-display-retry').addEventListener('click', () => confirmDisplays(true));
  $('#btn-preview-retry').addEventListener('click', () => {
    if (!S.current || !S.previewImage) return;
    if (!S.previewImage.url && !S.previewImage.pending) loadPreviewImage(S.current);
    else if (needsSourceSize() && S.previewImage.measureFailed) {
      S.previewImage.measureFailed = false;
      paintPreview();
    }
  });
  $('#preview-monitor').addEventListener('click', () => {
    if ($('#preview-monitor').disabled) return;
    const monitors = previewMonitors();
    const index = monitors.findIndex(m => m.id === previewMonitor()?.id);
    previewDisplayId = monitors[(index + 1) % monitors.length].id;
    cancelPreviewGesture();
    flushFraming();
    paintPreview();
    paintSide();
  });
  $('#btn-save-framing').addEventListener('click', () => saveFraming());
  $('#btn-reset-framing').addEventListener('click', () => saveFraming(true));
}

/* ---------------- apply / export / mode ---------------- */
function setApplyRetry(retry) {
  const label = $('#apply-label');
  label.dataset.i18n = retry ? 'retryApply' : S.lockScreen ? 'applyLockScreen' : 'apply';
  label.textContent = t(label.dataset.i18n);
}
function framedPayload() {
  flushFraming();
  const topology = previewMonitors().map(({ id, x, y, width, height }) => ({ id, x, y, width, height }));
  const { width, height } = previewLayout;
  return { item: S.current, style: previewStyle(), monitorId: applyMonitorId(), lockScreen: S.lockScreen,
    topology, removalRevision: selectedRevision, framing: { ...S.framing }, viewport: { width, height } };
}

async function exportFramedWallpaper() {
  if (!previewReady() || !previewMonitor()) return;
  const preview = S.previewImage;
  const displays = S.status;
  const payload = { ...framedPayload(), previewDisplayId: previewMonitor().id };
  let result;
  try { result = await api.exportFramedWallpaper(payload); }
  catch (error) { result = { error: error.message }; }
  if (S.previewImage !== preview) return;
  if (result.code === 'DESKTOP_UNAVAILABLE' && S.status === displays) {
    receiveDisplays({ ok: false, error: result.error, removalRevision });
  }
  toast(result.ok ? t('imageSaved') : result.canceled ? t('cancelled') : [t('saveFailed'), result.error].filter(Boolean).join(' / '));
}

async function applyCurrent() {
  if (!previewReady() || S.busy || S.pendingRecovery) return;
  applyingPreview = S.previewImage;
  S.busy = true;
  paintSide();
  const preview = S.previewImage;
  const button = $('#apply-bar');
  button.classList.add('is-busy');
  button.disabled = true;
  $('#receipt').title = '';
  $('#receipt').textContent = t(S.lockScreen ? 'preparingWallpaper' : 'readDisplay');
  const revision = recoveryRevision;
  const snapshot = desktopRecovery;
  const displays = S.status;
  let r;
  try {
    r = await api.apply(framedPayload());
  }
  catch (e) { r = { ok: false, error: String(e.message || e) }; }
  const current = acceptRecoveryReceipt(r, revision, snapshot);
  const acceptedRevision = recoveryRevision;
  if (current && r.code === 'DESKTOP_UNAVAILABLE' && S.previewImage === preview && S.status === displays) {
    receiveDisplays({ ok: false, error: r.error, removalRevision });
  }
  if (current && r.code === 'DESKTOP_CHANGED' && S.previewImage === preview) await confirmDisplays(true);
  S.busy = false;
  button.classList.remove('is-busy');
  applyingPreview = null;
  paintSide();
  if (!current || acceptedRevision !== recoveryRevision || S.previewImage !== preview) return;
  const receipt = $('#receipt');
  if (!r.ok) {
    receipt.title = r.error || '';
    const message = { IMAGE_NETWORK: 'imageNetworkError', IMAGE_SOURCE: 'imageRejected',
      IMAGE_MISSING: 'imageMissing', IMAGE_DECODE: 'imageDecode', DESKTOP_CHANGED: 'desktopChanged' }[r.code]
      || { download: 'imageNetworkError', prepare: 'imageDecode', compose: 'composeFailed', write: 'writeFailed', lock: 'lockFailed' }[r.stage]
      || 'displayFailed';
    receipt.textContent = [t(message), recoveryOutcome(r)].filter(Boolean).join('\n');
    setApplyRetry(!S.pendingRecovery);
    toast(t('applyFailed'));
    return;
  }
  setApplyRetry(false);
  receipt.title = '';
  receipt.textContent = r.lockScreen ? t('lockApplied') :
    t('okLabel') + ' / ' + r.style.toUpperCase() + ' / ' + t('display') + ' ' + r.targetCount;
  const warnings = [
    [r.persistence, r.lockScreen ? 'lockSaveFailed' : 'undoSaveFailed'], [r.history, 'historyWriteFailed']
  ].filter(([result]) => result?.ok === false);
  for (const [, key] of warnings) receipt.textContent += ' · ' + t(key);
  receipt.title = warnings.map(([result]) => result.error).filter(Boolean).join(' / ');
  const detail = $('#detail');
  detail.classList.remove('is-applied');
  void detail.offsetWidth;
  detail.classList.add('is-applied');
  setTimeout(() => detail.classList.remove('is-applied'), 500);
  toast(warnings.length ? receipt.textContent : t(r.lockScreen ? 'lockApplied' : 'applied'));
}

function recoveryFrom(state) {
  if (['none', 'pending', 'damaged'].includes(state.desktopRecovery?.kind)) return state.desktopRecovery;
  if (typeof state.pendingRecovery === 'boolean') return { kind: state.pendingRecovery ? 'pending' : 'none' };
  return null;
}

function sameRecovery(left, right) {
  return left?.kind === right.kind && left.confirmationId === right.confirmationId;
}

function updateRecovery(state) {
  const next = recoveryFrom(state);
  if (typeof state.undoAvailable === 'boolean') S.undoAvailable = state.undoAvailable;
  if (!next) {
    if (typeof state.undoAvailable === 'boolean') paintSide();
    return;
  }
  if (!sameRecovery(next, desktopRecovery) || next.backupAvailable !== desktopRecovery.backupAvailable) {
    recoveryRevision++;
    recoveryError = '';
    if (recoveryConfirmation) closeRecoveryDialog();
    applyingPreview = null;
    $('#receipt').textContent = $('#receipt').title = '';
    $('#desktop-profile-status').textContent = $('#desktop-profile-status').title = '';
  }
  desktopRecovery = next;
  S.pendingRecovery = next.kind !== 'none';
  if (S.pendingRecovery) setApplyRetry(false);
  paintSide();
  refreshMotionRecovery();
}

// Main broadcasts the resulting state before resolving its own IPC. Allow that
// single matching transition to carry observations without replaying its state.
function acceptRecoveryReceipt(result, revision, snapshot) {
  if (snapshot === desktopRecovery) {
    updateRecovery(result);
    return true;
  }
  return recoveryRevision <= revision + 1 && sameRecovery(recoveryFrom(result), desktopRecovery);
}

function recoveryOutcome(result) {
  const rows = Array.isArray(result.observations) ? result.observations : [];
  if (typeof result.rollback !== 'boolean' && !rows.length) return '';
  const lines = [t(result.rollback === true ? 'rollbackComplete' : 'rollbackPartial')];
  const status = { restored: 'screenRestored', original: 'screenOriginal', external: 'screenExternal' };
  for (const row of rows) {
    if (!row || typeof row.id !== 'string') continue;
    const monitor = S.monitors.find(m => m.id === row.id);
    const name = Number.isInteger(monitor?.index) ? pad(monitor.index + 1, 2) : row.id;
    lines.push(`${t('monitor')} ${name} · ${t(Object.hasOwn(status, row.status) ? status[row.status] : 'screenUnverified')}`);
  }
  return lines.join('\n');
}

function paintRecoveryControls() {
  const { kind, confirmationId, backupAvailable } = desktopRecovery;
  const paused = S.pendingRecovery;
  const damaged = kind === 'damaged';
  const reason = paused ? t(damaged ? 'damagedDesktop' : 'pendingDesktop') : '';
  const backup = damaged && typeof backupAvailable === 'boolean' ? t(backupAvailable ? 'backupReady' : 'backupNeeded') : '';
  const note = [reason, backup, recoveryError].filter(Boolean).join(' ');
  const finish = t(damaged ? 'archiveDamaged' : 'finishRecovery');
  const canFinish = paused && typeof confirmationId === 'string' && confirmationId.length > 0 && !S.busy;
  const gallery = $('#gallery-recovery');
  gallery.hidden = !paused;
  gallery.textContent = reason;
  gallery.disabled = S.busy;
  $('#recovery-note').textContent = note;
  $('#recovery-note').hidden = !paused;
  $('#btn-finish-recovery').textContent = finish;
  $('#btn-finish-recovery').hidden = !paused;
  $('#btn-finish-recovery').disabled = !canFinish;
  $('#recovery-heading').textContent = reason;
  $('#recovery-description').textContent = [backup, t(damaged ? 'archiveExplanation' : 'finishExplanation'), recoveryError].filter(Boolean).join(' ');
  $('#recovery-confirm').textContent = finish;
  $('#recovery-confirm').disabled = !canFinish;
  $('#recovery-continue').hidden = kind !== 'pending';
  $('#recovery-continue').disabled = S.busy;
  $('#btn-restore-desktop-profile').disabled = $('#btn-save-desktop-profile').disabled = S.busy || paused;
}

function showRecoveryDialog() {
  if (S.busy || desktopRecovery.kind === 'none' || $('#recovery-dialog').open) return;
  recoveryConfirmation = { kind: desktopRecovery.kind, confirmationId: desktopRecovery.confirmationId };
  $('#recovery-dialog').showModal();
}

function closeRecoveryDialog() {
  recoveryConfirmation = null;
  if ($('#recovery-dialog').open) $('#recovery-dialog').close();
}

function confirmRecovery() {
  const target = recoveryConfirmation;
  if (!target || !$('#recovery-dialog').open || !sameRecovery(target, desktopRecovery) ||
      !target.confirmationId || S.busy) return;
  closeRecoveryDialog();
  desktopAction(() => api.finishDesktopRecovery(target), 'finishedRecovery', '#receipt');
}

async function desktopAction(action, success, selector) {
  if (S.busy) return;
  if (action === api.undoWallpaper && (desktopRecovery.kind === 'damaged' || (!S.undoAvailable && desktopRecovery.kind !== 'pending'))) return;
  if ([api.saveDesktopProfile, api.restoreDesktopProfile].includes(action) && S.pendingRecovery) return;
  S.busy = true;
  const revision = recoveryRevision;
  const snapshot = desktopRecovery;
  const preview = S.previewImage;
  paintSide();
  const output = $(selector);
  output.textContent = t('checking');
  let result;
  try { result = await action(); }
  catch (error) { result = { ok: false, error: error.message }; }
  S.busy = false;
  const current = acceptRecoveryReceipt(result, revision, snapshot);
  const finishing = success === 'finishedRecovery';
  const replaced = finishing && desktopRecovery.kind !== 'none' && !sameRecovery(snapshot, desktopRecovery);
  if (current && finishing && !replaced && desktopRecovery.kind !== 'none') {
    recoveryError = result.error || '';
  }
  paintSide();
  if (!current || replaced || (selector === '#receipt' && S.previewImage !== preview)) return;
  output.title = [result.error, result.persistence?.error].filter(Boolean).join(' / ');
  const outcome = recoveryOutcome(result);
  const pending = desktopRecovery.kind === 'pending' && action === api.undoWallpaper;
  let summary = pending ? t('pendingDesktop') : t(success);
  if (outcome && !pending) summary = '';
  if (!result.ok) summary = [t('failedLabel'), result.error].filter(Boolean).join(' / ');
  const message = [summary, outcome, result.persistence?.ok === false && t('undoSaveFailed')].filter(Boolean).join('\n');
  output.textContent = message;
  toast(message);
}
function localFramings() {
  return Object.keys(localStorage).filter(key => key.startsWith(FRAMING_KEY_PREFIX)).map(key => {
    const id = key.slice(FRAMING_KEY_PREFIX.length);
    return [id, storedFraming(id)];
  }).filter(([, frame]) => frame);
}

let mergeToken = null;
let backupRevision = 0;
function clearBackupPreview() {
  backupRevision++;
  if (mergeToken) api.cancelBackup(mergeToken);
  mergeToken = null;
  $('#backup-preview').hidden = true;
}
async function transferBackup(action) {
  const output = $('#backup-status');
  const buttons = ['btn-export-backup', 'btn-import-backup', 'btn-import-legacy', 'btn-confirm-merge'].map(id => $('#' + id));
  if (buttons.some(button => button.disabled)) return;
  buttons.forEach(button => { button.disabled = true; });
  const token = mergeToken;
  if (action === 'confirm') mergeToken = null;
  clearBackupPreview();
  const revision = backupRevision;
  output.textContent = t('checking');
  output.title = '';
  try {
    let result;
    if (action === 'export') result = await api.exportBackup(localFramings());
    else if (action === 'confirm') result = await api.confirmBackup(token);
    else result = await api.importBackup(action, localFramings());
    if (revision !== backupRevision && action !== 'confirm') {
      if (result.token) api.cancelBackup(result.token);
      return;
    }
    if (result.canceled) { output.textContent = ''; return; }
    if (!result.ok) {
      output.title = result.error || '';
      const message = { BACKUP_IMAGE_MISSING: 'backupImageMissing', BACKUP_INVALID: 'backupInvalid',
        BACKUP_TOO_LARGE: 'backupTooLarge', BACKUP_IMAGE_UNSUPPORTED: 'backupImageUnsupported' }[result.code];
      output.textContent = t(message || 'backupError');
      return;
    }
    if (result.token) {
      mergeToken = result.token;
      output.textContent = ['added', 'duplicate', 'conflict', 'missing', 'overLimit', 'unidentified']
        .filter(key => key !== 'unidentified' || result.summary[key])
        .map(key => t(key) + ' ' + result.summary[key]).join(' · ');
      $('#backup-preview').hidden = false;
      $('#btn-confirm-merge').focus();
      return;
    }
    if (action === 'confirm') {
      setFavorites(result.favorites);
      S.history = result.history;
      importedFrames = new Map(result.framings);
      renderSearch(false, true);
    }
    const { favorites, history, framings, profiles } = result.count;
    output.textContent = [t(action === 'export' ? 'backupExported' : 'backupImported'),
      favorites + ' ' + t('backupFavorites'), history + ' ' + t('historyCount'),
      framings + ' ' + t('backupFramings'), profiles + ' ' + t('backupProfiles'),
      result.summary?.unidentified && t('unidentified') + ' ' + result.summary.unidentified,
      result.unmatched ? t('backupUnmatched') : ''].filter(Boolean).join(' · ');
  } catch (error) {
    output.title = error.message;
    output.textContent = t('backupError');
  } finally {
    buttons.forEach(button => { button.disabled = false; });
  }
}

async function saveImageAs() {
  if (!S.current) return;
  toast(t('savingImage'));
  let r;
  try { r = await api.saveImageAs(S.current); }
  catch (e) { r = { ok: false, error: String(e.message || e) }; }
  toast(r.ok ? t('imageSaved') : r.canceled ? t('cancelled') : `${t('saveFailed')} / ${(r.error || '').slice(0, 30)}`);
}
async function requestWindowMode(mode) {
  try {
    // The native completion event owns the displayed mode. A tray action
    // can supersede this request before its IPC reply reaches the renderer.
    const result = mode ? await api.setWindowMode(mode) : await api.toggleWindowMode();
    if (result?.ok === false) toast(t('failedLabel'));
  } catch { toast(t('failedLabel')); }
}

/* ---------------- settings ---------------- */
function paintSourceReport() {
  const report = $('#sources-report');
  report.innerHTML = '';
  for (const src of S.sources) {
    const row = document.createElement('div');
    row.className = 'source-report-row';
    const state = !src.configured ? t('notConnected') : src.loading ? t('checking')
      : src.stale ? `${t('usingCache')} / ${src.count} ${t('images')}`
      : src.ok ? `${t('okLabel')} / ${src.count} ${t('images')}` : `${t('failedLabel')} / ${(src.error || '').slice(0, 26)}`;
    row.innerHTML = `<span>${SOURCE_NAMES[src.id] || src.id.toUpperCase()}</span>` +
      `<span class="sr-state${src.ok ? ' is-ok' : ''}">${esc(state)}</span>`;
    report.appendChild(row);
  }
}

async function openSettings() {
  $('#search').blur();
  const s = $('#settings');
  const opening = !s.classList.contains('is-open');
  paintSourceReport();
  $('#folder-list').innerHTML = S.folders.length
    ? S.folders.map(f => `<div class="folder-row">${esc(f)}</div>`).join('')
    : `<div class="folder-row">${esc(t('localFolderNone'))}</div>`;
  for (const [id, key] of [['cred-unsplash', 'unsplash'], ['cred-pexels', 'pexels'],
      ['cred-ai-key', 'aiApiKey'], ['cred-serper', 'serperKey'], ['cred-brave', 'braveKey']]) {
    const el = $('#' + id);
    if (!el) continue;
    if (opening) el.value = '';
    el.placeholder = `${t(el.dataset.i18nPh)}${S.credentials[key] ? ' · ✓' : ''}`;
  }
  const mask = S.settings.wallhavenPurity || '100';
  if (opening) {
    document.querySelectorAll('.rating-word').forEach((button, index) =>
      button.setAttribute('aria-pressed', String(mask[index] === '1')));
    $('#cred-wallhaven').value = '';
    $('#rating-status').textContent = mask[2] === '1' && !S.credentials.wallhaven ? t('ratingNeedsKey') : '';
  }
  $('#cred-wallhaven').placeholder = S.credentials.wallhaven ? t('ratingStoredKey') : 'WALLHAVEN API KEY';
  if (opening) {
    S.aiProviderDraft = S.credentials.aiProvider === 'gemini' ? 'gemini' : 'openai';
    $('#cred-ai-base').value = S.credentials.aiBaseUrl || '';
    $('#cred-ai-model').value = S.credentials.aiModel || '';
  }
  paintAiProviderWords();
  const aiStatus = $('#ai-test-status');
  if (aiStatus) { aiStatus.textContent = ''; aiStatus.classList.remove('is-bad'); }
  $('#btn-autostart').textContent = `${t('autoStart')} / ${S.settings.autoStart ? t('on') : t('off')}`;
  $('#lock-probe').textContent = `${t('lockScreen')} / ${t('checking')}`;
  paintModeWords();
  await refreshCacheInfo();
  s.classList.remove('is-closing'); s.classList.add('is-open');
  s.setAttribute('aria-hidden', 'false');
  toast(t('settingsOpened'));
  const probe = await api.lockProbe();
  const el = $('#lock-probe');
  el.textContent = probe && probe.ok ? t('lockAvailable')
    : `${t('lockBlocked')} — ${((probe && probe.error) || 'unknown').slice(0, 36)}`;
  el.classList.toggle('is-bad', !(probe && probe.ok));
}
async function refreshCacheInfo() {
  const r = await api.cacheInfo();
  if (r && r.ok) $('#cache-info').textContent = `${t('cacheLabel')} ${(r.bytes / 1048576).toFixed(1)} MB / ${r.count} ${t('files')}`;
}
function closeSettings() {
  const s = $('#settings');
  if (!s.classList.contains('is-open')) return;
  clearBackupPreview();
  $('#backup-status').textContent = '';
  toast(t('settingsClosed'));
  s.classList.add('is-closing');
  const finish = () => {
    s.classList.remove('is-open', 'is-closing');
    s.setAttribute('aria-hidden', 'true');
    queueWallhavenAutoLoad();
  };
  if (reducedMotion.matches) finish();
  else setTimeout(finish, 400);
}

/* ---------------- misc ---------------- */
function toast(msg) {
  const el = $('#toast'); el.textContent = msg; el.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-on'), 2400);
}
function updateCatalog(data, { preserveOrder = false } = {}) {
  S.items = (data.items || []).map(item => {
    const previous = indexedItems.get(item.id);
    if (!previous || thumbOf(previous) !== thumbOf(item)) return item;
    if (previous.fullUrl === item.fullUrl && wallpaperSearch.resolutionTier(item) === 'unknown' &&
        wallpaperSearch.resolutionTier(previous) !== 'unknown') {
      Object.assign(item, { width: previous.width, height: previous.height, sizeFromThumb: false, ratio: previous.ratio });
    }
    if (previous.thumbWidth) {
      item.thumbWidth = previous.thumbWidth;
      item.thumbHeight = previous.thumbHeight;
      if (!item.width || !item.height) item.sizeFromThumb = previous.sizeFromThumb;
      item.ratio ||= previous.ratio;
    }
    return item;
  });
  S.sources = data.sources || [];
  if ($('#settings').classList.contains('is-open')) paintSourceReport();
  indexCatalog();
  renderSearch(preserveOrder || $('#grid').scrollTop > 0, true);
  refreshSuggestions();
}

async function refresh() {
  if (refreshing) return;
  if (loadingMore) {
    refreshQueued = true;
    return;
  }
  refreshQueued = false;
  autoLoadFailures = 0;
  wallhavenAutoAfter = 0;
  refreshing = true;
  paintWallhavenMore();
  const refreshButton = $('#btn-refresh');
  refreshButton.title = '';
  toast(t('refreshing'));
  const initialRequest = onlineRequest;
  try {
    updateCatalog(await api.refreshSources());
    if (initialRequest !== onlineRequest || S.aiResults) return;
    if (S.scope === 'all' && S.resolution !== 'unknown') {
      if (wallpaperSearch.normalize(S.query)) await submitSearch(false, true);
      else if (filteredWallhaven() && Date.now() >= wallhavenRetryAt) {
        const request = onlineRequest;
        try {
          const result = await api.wallhavenMore('', 1, S.genre, onlineFilters(), true);
          if (wallhavenCooldown(result)) return;
          if (request === onlineRequest) mergeOnlinePage(result, true, true);
        } catch (error) {
          if (request !== onlineRequest) return;
          if (wallhavenNextSearchPage === undefined) wallhavenNextSearchPage = 1;
          if (wallhavenNextSearchPage === 1) {
            autoLoadFailures = 1;
            wallhavenAutoAfter = Date.now() + 6000;
          }
          throw error;
        }
      }
    }
    toast(`${pad(S.items.length)} ${t('indexed')}`);
  } catch {
    refreshButton.title = t('searchUnavailable');
    toast(refreshButton.title);
  } finally { refreshing = false; paintWallhavenMore(); loadGenreFeed(); queueWallhavenAutoLoad(); }
}

function filteredWallhaven() {
  return S.animeOnly || S.genre !== 'all' || S.ratio !== 'any' || S.resolution !== 'any';
}

function onlineFilters() {
  return { animeOnly: characterStyle(), genre: S.genre, ratio: S.ratio, resolution: S.resolution, sort: S.sort };
}

function mergeOnlinePage(result, preserveOrder = true, refreshFirst = false) {
  if (!refreshFirst || wallhavenNextSearchPage === undefined) wallhavenNextSearchPage = result.nextPage;
  if (result.status === 'retryable') throw new Error(result.code);
  for (const item of result.items) onlineItems.set(item.id, item);
  const key = wallhavenBrowseKey();
  if (key) {
    wallhavenBrowseFeeds.delete(key);
    wallhavenBrowseFeeds.set(key, { items: onlineItems, nextPage: wallhavenNextSearchPage });
    if (wallhavenBrowseFeeds.size > 16) wallhavenBrowseFeeds.delete(wallhavenBrowseFeeds.keys().next().value);
  }
  renderSearch(preserveOrder, true);
  refreshSuggestions();
}

function wallhavenBrowseKey(includeSearch = false) {
  if (S.scope !== 'all' || S.aiResults || S.resolution === 'unknown' ||
      (!includeSearch && wallpaperSearch.normalize(S.query)) || !filteredWallhaven()) return null;
  return JSON.stringify([S.animeOnly, S.genre, S.ratio, S.resolution, S.sort]);
}

function wallhavenMorePage() {
  if (selectedCharacterIntent()) return null;
  if (S.scope !== 'all' || S.aiResults || S.resolution === 'unknown' || S.settings.wallhavenPurity === '000') return null;
  if (wallpaperSearch.normalize(S.query)) return wallhavenNextSearchPage;
  const feed = S.sources.find(entry => entry.id === 'wallhaven');
  if (!feed) return null;
  if (filteredWallhaven()) return wallhavenNextSearchPage === undefined ? 1 : wallhavenNextSearchPage;
  return feed.loading ? null : feed.nextPage;
}

function loadGenreFeed() {
  const key = wallhavenBrowseKey();
  if (!key || wallhavenNextSearchPage !== undefined || wallhavenMorePage() !== 1) return;
  const previous = wallhavenBrowseFeeds.get(key);
  if (previous) {
    onlineItems = previous.items;
    wallhavenNextSearchPage = previous.nextPage;
    renderSearch(false, true);
  } else {
    queueWallhavenAutoLoad();
  }
}

function paintWallhavenMore() {
  const button = $('#btn-wallhaven-more');
  const page = wallhavenMorePage();
  button.hidden = !page;
  const toggle = $('#btn-wallhaven-auto');
  toggle.hidden = !page && (!loadingMore || S.aiResults !== null || S.scope !== 'all');
  toggle.textContent = t(autoLoadPaused ? 'resumeAuto' : 'pauseAuto');
  toggle.setAttribute('aria-pressed', String(autoLoadPaused));
  button.disabled = refreshing || loadingMore;
  button.textContent = t(loadingMore ? 'loadingMore' : autoLoadFailures >= MAX_AUTO_FAILURES ? 'retryMore' : 'moreWallhaven');
  const empty = $('#empty-state span');
  let message = S.query.trim() ? 'searchEmpty' : 'nothing';
  if (page && Date.now() < wallhavenRetryAt) message = 'searchCooldown';
  else if (page && autoLoadFailures >= MAX_AUTO_FAILURES) message = 'loadingPaused';
  else if (loadingMore || (page && !autoLoadPaused)) message = 'waitingForImages';
  if (onlineStatus) message = onlineStatus;
  if (S.aiResults) message = aiStatus() || 'searchEmpty';
  if (message === 'searchEmpty' && selectedCharacterIntent()?.series) message = 'noCharacterMatch';
  empty.textContent = t(characterNotice() || onlineMeta?.characterStatus || message);
  paintSizeHint();
}

function wallhavenCooldown(result) {
  if (result?.status !== 'cooldown' || !Number.isFinite(result.retryAt)) return false;
  wallhavenRetryAt = Math.max(wallhavenRetryAt, result.retryAt);
  return true;
}

async function loadMoreWallhaven(automatic = false) {
  const page = wallhavenMorePage();
  if (!page || loadingMore || refreshing || (automatic && autoLoadPaused)) return;
  if (Date.now() < wallhavenRetryAt) {
    if (!automatic) toast(t('searchCooldown'));
    queueWallhavenAutoLoad();
    return;
  }
  clearTimeout(autoLoadTimer);
  autoLoadTimer = 0;
  if (!automatic) {
    autoLoadFailures = 0;
  }
  const query = wallpaperSearch.normalize(S.query) ? S.query.trim() : '';
  const genre = S.genre;
  const supplemental = Boolean(query) || filteredWallhaven();
  const request = onlineRequest;
  if (supplemental) wallhavenNextSearchPage = page;
  loadingMore = true;
  wallhavenAutoAfter = Date.now() + PAGE_LOAD_INTERVAL;
  paintWallhavenMore();
  try {
    const result = await api.wallhavenMore(query, page, genre, onlineFilters());
    if (request !== onlineRequest || wallhavenCooldown(result)) return;
    if (!supplemental) updateWallhavenIndex(result);
    else if (request === onlineRequest) mergeOnlinePage(result, Boolean(query) || page > 1);
    if (request === onlineRequest) {
      autoLoadFailures = 0;
    }
  } catch (error) {
    if (request === onlineRequest) {
      autoLoadFailures++;
      const backoff = Math.min(60000, 6000 * 2 ** (autoLoadFailures - 1));
      wallhavenAutoAfter = Date.now() + backoff;
      if (autoLoadFailures === MAX_AUTO_FAILURES) toast(t('loadingPaused'));
    }
  } finally {
    loadingMore = false;
    paintWallhavenMore();
    if (refreshQueued) refresh();
    else { loadGenreFeed(); queueWallhavenAutoLoad(); }
  }
}

function queueWallhavenAutoLoad() {
  if (autoLoadTimer || !canPrefetchWallhaven()) return;
  const due = Math.max(wallhavenAutoAfter, wallhavenRetryAt);
  const timer = setTimeout(() => {
    if (autoLoadTimer !== timer) return;
    autoLoadTimer = 0;
    if (canPrefetchWallhaven()) loadMoreWallhaven(true);
  }, Math.min(2147483647, Math.max(16, due - Date.now())));
  autoLoadTimer = timer;
}

function canPrefetchWallhaven() {
  return !autoLoadPaused && autoLoadFailures < MAX_AUTO_FAILURES && !loadingMore && !refreshing &&
    !composingSearch && onlineStatus !== 'searchLoading' && Boolean(wallhavenMorePage());
}

function resetOnlineSearch() {
  if (onlineStatus === 'searchLoading') api.cancelSources?.();
  clearTimeout(autoLoadTimer);
  autoLoadTimer = 0;
  autoLoadFailures = 0;
  onlineRequest++;
  onlineStatus = '';
  onlineMeta = null;
  onlineSearchKey = '';
  onlineItems = new Map();
  wallhavenNextSearchPage = undefined;
}

function paintAiProviderWords() {
  document.querySelectorAll('.ai-provider-word').forEach(w =>
    w.classList.toggle('is-active', w.dataset.provider === S.aiProviderDraft));
}

function syncSearchInput() {
  const value = $('#search').value;
  if (value !== S.query) {
    illustrationQuery = null;
    S.query = value;
    if (S.aiResults) exitAiResults();
    resetOnlineSearch();
    $('#grid').scrollTop = 0;
    paintClearFilters();
    renderSearch();
    loadGenreFeed();
  }
  if (!S.aiMode) updateSuggestions();
}

function submittedQueryKey() {
  return JSON.stringify([S.animeOnly, S.genre, S.query.trim(), S.ratio, S.resolution]);
}

async function submitSearch(userSubmitted = true, force = false) {
  const query = S.query.trim();
  const genre = S.genre;
  closeSuggestions();
  rememberSearch(query);
  const words = wallpaperSearch.terms(query);
  if (favoriteQuery()) return;
  const discover = /\p{Script=Han}/u.test(query) && !(selectedCharacterIntent()?.id && !selectedCharacterIntent()?.pending);
  if (!words.length || characterNotice() && !discover || S.scope !== 'all' ||
      (!discover && !selectedCharacterIntent() && !S.sources.some(entry => entry.configured && entry.searchable))) {
    toast(`${pad(S.filtered.length)} ${t('images')}`);
    return;
  }
  const key = submittedQueryKey();
  if (!force && key === onlineSearchKey) return;
  onlineSearchKey = key;
  const request = ++onlineRequest;
  const attempted = S.sources.filter(entry => entry.configured && entry.searchable).length;
  onlineStatus = 'searchLoading';
  onlineMeta = null;
  paintSearchCount();
  let result;
  try { result = await api.searchSources(query, genre, onlineFilters()); }
  catch { result = { ok: false, items: [], failed: ['online'] }; }
  if (request !== onlineRequest) return;
  onlineMeta = result;
  if (result.excludedBySize?.length) result = { ...result, items: [...result.items, ...result.excludedBySize] };
  onlineStatus = searchOutcome(result, result.total ?? attempted);
  if (onlineStatus === 'searchEmpty' && S.filtered.length) onlineStatus = '';
  if (force) mergeOnlinePage({
    items: result.items,
    nextPage: result.failed.includes('wallhaven') ? wallhavenNextSearchPage ?? result.wallhavenNextPage : result.wallhavenNextPage
  }, true, true);
  else {
    onlineItems = new Map(result.items.map(item => [item.id, item]));
    wallhavenNextSearchPage = result.wallhavenNextPage || null;
    renderSearch(false, true);
  }
  if (result.failed.length || result.issues?.length) onlineSearchKey = '';
  if (userSubmitted || result.failed.length) {
    toast(onlineStatus ? t(onlineStatus) : `${pad(S.filtered.length)} ${t('images')}`);
  }
}
async function toggleFav() {
  if (!S.current) return;
  const item = S.current;
  try {
    const res = await api.toggleFavorite(item);
    updateFavorites(res.favorites, item.id);
    const favBtn = $('#btn-fav');
    if (favBtn) {
      favBtn.classList.remove('is-pop');
      void favBtn.offsetWidth;
      favBtn.classList.add('is-pop');
      setTimeout(() => favBtn.classList.remove('is-pop'), 420);
    }
    toast(res.favorited ? t('savedToast') : t('removed'));
  } catch { toast(t('saveFailed')); }
}

function openFavoriteNameDialog() {
  if (!S.current || !isFav(S.current.id)) return;
  const dialog = $('#favorite-name-dialog');
  if (dialog.open) return;
  const input = $('#favorite-name');
  dialog.dataset.id = S.current.id;
  input.value = customName(S.current) || S.current.title || '';
  $('#favorite-name-error').hidden = true;
  dialog.showModal();
  input.select();
}

async function saveFavoriteName(event) {
  event.preventDefault();
  const dialog = $('#favorite-name-dialog');
  const save = $('#favorite-name-save');
  const cancel = $('#favorite-name-cancel');
  if (save.disabled) return;
  save.disabled = cancel.disabled = true;
  const id = dialog.dataset.id;
  let result;
  try { result = await api.renameFavorite(id, $('#favorite-name').value); }
  catch { result = { ok: false }; }
  finally { save.disabled = cancel.disabled = false; }
  if (!result.ok) {
    const key = { INVALID_NAME: 'favoriteNameInvalid', NOT_FAVORITE: 'favoriteNameMissing' }[result.code];
    const error = $('#favorite-name-error');
    error.textContent = t(key || 'saveFailed');
    error.hidden = false;
    return;
  }
  updateFavorites(result.favorites, id);
  dialog.close();
  toast(t('favoriteNameSaved'));
}

function paintSort() {
  for (const button of $('#sort-control').querySelectorAll('[data-sort]')) {
    const active = button.dataset.sort === S.sort;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  }
}

function bind() {
  $('#btn-similar').addEventListener('click', openSimilar);
  $('#similar-close').addEventListener('click', () => $('#similar-dialog').close());
  $('#similar-dialog').addEventListener('close', () => {
    if ($('#similar-dialog').open) return;
    similarRequest++;
    api.cancelSimilar(similarTicket);
    similarTicket = null;
    $('#similar-grid').replaceChildren();
  });
  $('#sort-control').addEventListener('click', event => {
    const sort = event.target.closest('[data-sort]')?.dataset.sort;
    if (!SORTS.includes(sort) || sort === S.sort) return;
    const restart = filteredWallhaven() || Boolean(S.query.trim());
    const submitted = Boolean(onlineSearchKey);
    if (restart) resetOnlineSearch();
    S.sort = sort;
    if (S.aiResults) S.aiSortActive = sort !== 'relevance';
    paintSort();
    persistFilters();
    $('#grid').scrollTop = 0;
    renderSearch();
    if (restart && submitted) submitSearch(false);
    else loadGenreFeed();
  });
  const search = $('#search');
  search.addEventListener('compositionstart', () => { composingSearch = true; closeSuggestions(); });
  search.addEventListener('compositionend', () => { composingSearch = false; syncSearchInput(); });
  search.addEventListener('input', event => { if (!composingSearch && !event.isComposing) syncSearchInput(); });
  search.addEventListener('focus', updateSuggestions);
  search.addEventListener('click', () => { if (!suggestionsOpen()) updateSuggestions(); });
  search.addEventListener('blur', closeSuggestions);
  const clearHistory = $('#btn-clear-search-history');
  clearHistory.addEventListener('mousedown', event => event.preventDefault());
  clearHistory.addEventListener('click', clearRecentSearches);
  $('#btn-ai-mode')?.addEventListener('click', () => {
    S.aiMode = !S.aiMode;
    paintAiMode();
    toast(t(S.aiMode ? 'aiModeOn' : 'aiModeOff'));
    if (S.aiMode) {
      resetOnlineSearch();
      closeSuggestions();
      if ($('#search').value.trim()) submitAiSearch();
      else $('#search').focus();
    } else if (S.aiResults) {
      exitAiResults();
    }
  });
  $('#btn-character-style').addEventListener('click', () => {
    illustrationQuery = S.query;
    resetOnlineSearch();
    renderSearch();
    if (S.aiMode) submitAiSearch();
    else submitSearch();
  });
  $('#btn-ai-exit').addEventListener('click', exitAiResults);
  $('#btn-ai-cancel').addEventListener('click', () => {
    if (!cancelAiSearch()) return;
    paintAiBanner();
    toast(t('aiStopped'));
  });
  $('#btn-win-mode')?.addEventListener('click', () => requestWindowMode());
  $('#btn-win-hide')?.addEventListener('click', () => api.hide());
  $('#btn-clear-filters')?.addEventListener('click', clearFilters);
  $('#btn-refresh').addEventListener('click', refresh);
  $('#btn-wallhaven-more').addEventListener('click', () => loadMoreWallhaven());
  $('#btn-wallhaven-auto').addEventListener('click', () => {
    autoLoadPaused = !autoLoadPaused;
    clearTimeout(autoLoadTimer);
    autoLoadTimer = 0;
    if (!autoLoadPaused) autoLoadFailures = 0;
    paintWallhavenMore();
    queueWallhavenAutoLoad();
  });
  $('#btn-back-to-top').addEventListener('click', backToTop);
  $('#grid').addEventListener('scroll', () => {
    paintVisibleCards();
    paintBackToTop();
    queueWallhavenAutoLoad();
  }, { passive: true });
  $('#grid').addEventListener('pointerleave', () => {
    clearTimeout(hoverPaperTimer);
    if (basePaperUrl && !$('#detail').classList.contains('is-open')) setPaper(basePaperUrl, true);
  });
  $('#btn-settings').addEventListener('click', openSettings);
  $('#btn-settings-close').addEventListener('click', closeSettings);
  $('#btn-close').addEventListener('click', closeDetail);
  bindPreviewControls();
  new ResizeObserver(paintPreview).observe($('#detail-preview'));
  $('#apply-bar').addEventListener('click', applyCurrent);
  $('#btn-undo-wallpaper').addEventListener('click', () => desktopAction(api.undoWallpaper, 'wallpaperUndone', '#receipt'));
  $('#gallery-recovery').addEventListener('click', showRecoveryDialog);
  $('#btn-finish-recovery').addEventListener('click', showRecoveryDialog);
  $('#recovery-cancel').addEventListener('click', closeRecoveryDialog);
  $('#recovery-dialog').addEventListener('cancel', () => { recoveryConfirmation = null; });
  $('#recovery-confirm').addEventListener('click', confirmRecovery);
  $('#recovery-continue').addEventListener('click', () => {
    if (!recoveryConfirmation || !sameRecovery(recoveryConfirmation, desktopRecovery) || desktopRecovery.kind !== 'pending' || S.busy) return;
    closeRecoveryDialog();
    desktopAction(api.undoWallpaper, 'wallpaperUndone', '#receipt');
  });
  $('#btn-save-desktop-profile').addEventListener('click', () => desktopAction(api.saveDesktopProfile, 'desktopProfileSaved', '#desktop-profile-status'));
  $('#btn-export-backup').addEventListener('click', () => transferBackup('export'));
  $('#btn-import-backup').addEventListener('click', () => transferBackup('backup'));
  $('#btn-import-legacy').addEventListener('click', () => transferBackup('legacy'));
  $('#btn-confirm-merge').addEventListener('click', () => transferBackup('confirm'));
  $('#btn-cancel-merge').addEventListener('click', () => {
    clearBackupPreview(); $('#backup-status').textContent = ''; $('#btn-import-backup').focus();
  });
  $('#btn-restore-desktop-profile').addEventListener('click', () => desktopAction(api.restoreDesktopProfile, 'desktopProfileRestored', '#desktop-profile-status'));
  $('#btn-fav').addEventListener('click', toggleFav);
  $('#btn-rename-favorite').addEventListener('click', openFavoriteNameDialog);
  $('#favorite-name-form').addEventListener('submit', saveFavoriteName);
  $('#favorite-name-cancel').addEventListener('click', () => $('#favorite-name-dialog').close());
  $('#favorite-name-dialog').addEventListener('cancel', event => {
    if ($('#favorite-name-save').disabled) event.preventDefault();
  });
  $('#btn-save').addEventListener('click', saveImageAs);
  $('#btn-export-framed').addEventListener('click', exportFramedWallpaper);
  $('#btn-source').addEventListener('click', () => {
    if (S.current && S.current.pageUrl) api.openExternal(S.current.pageUrl);
    else toast(t('noSourceLink'));
  });
  $('#btn-monitor').addEventListener('click', () => {
    if (S.busy || displayState !== 'ready') return;
    selectedRevision = removalRevision;
    if (targetDisconnected) {
      const monitors = previewMonitors();
      const next = monitors.find(m => m.id === S.monitorId) || monitors[0];
      if (!next) return;
      S.monitorId = next.id;
      targetDisconnected = false;
      S.lockScreen = false;
    } else if (S.lockScreen) {
      S.lockScreen = false;
      if (S.style !== 'span') S.monitorId = null;
    } else {
      const monitors = previewMonitors();
      const position = monitors.findIndex(m => m.id === S.monitorId);
      const next = monitors.length > 1 && S.style !== 'span' ? monitors[position + 1] : null;
      if (next) S.monitorId = next.id;
      else { S.monitorId = null; S.lockScreen = true; }
    }
    paintModeSelection();
    paintPreview();
    paintSide();
    setApplyRetry(false);
    $('#receipt').textContent = $('#receipt').title = '';
  });
  document.querySelectorAll('.ai-provider-word').forEach(w =>
    w.addEventListener('click', () => {
      S.aiProviderDraft = w.dataset.provider === 'gemini' ? 'gemini' : 'openai';
      paintAiProviderWords();
    }));
  $('#btn-save-ai')?.addEventListener('click', async () => {
    const patch = {
      aiProvider: S.aiProviderDraft,
      aiBaseUrl: ($('#cred-ai-base')?.value || '').trim(),
      aiModel: ($('#cred-ai-model')?.value || '').trim()
    };
    const key = ($('#cred-ai-key')?.value || '').trim();
    const serper = ($('#cred-serper')?.value || '').trim();
    const brave = ($('#cred-brave')?.value || '').trim();
    if (key) patch.aiApiKey = key;
    if (serper) patch.serperKey = serper;
    if (brave) patch.braveKey = brave;
    const r = await api.setCredentials(patch);
    if (r?.credentials) S.credentials = r.credentials;
    for (const id of ['cred-ai-key', 'cred-serper', 'cred-brave']) $('#' + id).value = '';
    openSettings();
    toast(t('aiSaved'));
  });
  $('#btn-test-ai')?.addEventListener('click', async () => {
    const status = $('#ai-test-status');
    if (status) { status.textContent = t('aiTesting'); status.classList.remove('is-bad'); }
    const draft = {
      aiProvider: S.aiProviderDraft,
      aiBaseUrl: ($('#cred-ai-base')?.value || '').trim(),
      aiModel: ($('#cred-ai-model')?.value || '').trim(),
      aiApiKey: ($('#cred-ai-key')?.value || '').trim()
    };
    let r;
    try { r = await api.aiTest(draft); }
    catch (e) { r = { ok: false, error: String(e.message || e) }; }
    if (status) {
      status.textContent = r.ok
        ? `✓ ${t('aiTestOk')} · ${(r.provider || '').toUpperCase()} / ${r.model || ''} (${r.latencyMs}ms)`
        : `× ${t('aiTestFailed')} · ${(r.error || 'unknown').slice(0, 80)}`;
      status.classList.toggle('is-bad', !r.ok);
    }
    toast(r.ok ? t('aiTestOk') : t('aiTestFailed'));
  });
  const ratingButtons = [...document.querySelectorAll('.rating-word')];
  for (const button of ratingButtons) button.addEventListener('click', () => {
    button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true'));
    $('#rating-status').textContent = t('ratingDirty');
  });
  $('#cred-wallhaven').addEventListener('input', () => { $('#rating-status').textContent = t('ratingDirty'); });
  $('#btn-save-rating').addEventListener('click', async event => {
    const save = event.currentTarget;
    const status = $('#rating-status');
    const key = $('#cred-wallhaven');
    const mask = ratingButtons.map(button => button.getAttribute('aria-pressed') === 'true' ? '1' : '0').join('');
    if (mask === S.settings.wallhavenPurity && !key.value.trim()) { status.textContent = t('nothingChanged'); return; }
    for (const control of [...ratingButtons, key, save]) control.disabled = true;
    try {
      const result = await api.setWallhaven(mask, key.value.trim()).catch(() => ({ error: 'ratingWriteFailed' }));
      if (result.error) { status.textContent = t(result.error); return; }
      if (result.revision < wallhavenAccessRevision) return;
      receiveWallhavenAccess(result);
      const wasAi = Boolean(S.aiResults) || S.aiBusy;
      S.settings.wallhavenPurity = result.mask;
      S.credentials = result.credentials;
      key.value = '';
      key.placeholder = S.credentials.wallhaven ? t('ratingStoredKey') : 'WALLHAVEN API KEY';
      status.textContent = t(mask[2] === '1' && !S.credentials.wallhaven ? 'ratingNeedsKey' : 'ratingSaved');
      resetOnlineSearch();
      wallhavenBrowseFeeds.clear();
      exitAiResults();
      updateCatalog(result);
      api.startSources(true);
      if (S.query.trim()) {
        if (wasAi) submitAiSearch();
        else submitSearch(false, true);
      } else loadGenreFeed();
    } catch { toast(t('searchUnavailable')); }
    finally { for (const control of [...ratingButtons, key, save]) control.disabled = false; }
  });
  $('#btn-save-cred').addEventListener('click', async () => {
    const patch = {};
    for (const [id, key] of [['cred-unsplash', 'unsplash'], ['cred-pexels', 'pexels']]) {
      const v = $('#' + id).value.trim(); if (v) patch[key] = v;
    }
    if (!Object.keys(patch).length) { toast(t('nothingChanged')); return; }
    const r = await api.setCredentials(patch);
    if (r && r.items) {
      S.credentials = r.credentials || S.credentials;
      resetOnlineSearch();
      updateCatalog(r);
    }
    $('#cred-unsplash').value = '';
    $('#cred-pexels').value = '';
    openSettings(); toast(t('credentialsSaved'));
  });
  $('#btn-add-folder').addEventListener('click', async () => {
    const r = await api.pickFolder();
    if (r && r.ok) {
      S.folders = r.folders;
      if (r.items) updateCatalog(r);
      openSettings(); toast(t('localFolderAdded'));
    }
  });
  $('#btn-autostart').addEventListener('click', async () => {
    const r = await api.setAutoStart(!S.settings.autoStart);
    S.settings.autoStart = Boolean(r.actual);
    $('#btn-autostart').textContent = `${t('autoStart')} / ${r.actual ? t('on') : t('off')}`;
    toast(r.actual ? t('autoStartOn') : t('autoStartOff'));
  });
  $('#btn-cache-clear').addEventListener('click', async () => {
    const r = await api.cacheClear(); await refreshCacheInfo();
    toast(r.ok ? `${t('cacheCleared')} / ${r.removed}` : t('cacheClearFailed'));
  });
  document.querySelectorAll('.language-word').forEach(w =>
    w.addEventListener('click', () => setLanguage(w.dataset.lang)));
  document.querySelectorAll('.mode-word').forEach(w =>
    w.addEventListener('click', () => requestWindowMode(w.dataset.mode)));

  document.addEventListener('keydown', e => {
    if (e.repeat && e.key === 'Enter' && ($('#similar-dialog').open || $('#recovery-dialog').open)) {
      e.preventDefault();
      return;
    }
    if ($('#similar-dialog').open || $('#motion-library').classList.contains('is-open') || $('#favorite-name-dialog').open || $('#recovery-dialog').open ||
        composingSearch || e.isComposing || e.keyCode === 229) return;
    const detailOpen = $('#detail').classList.contains('is-open');
    const settingsOpen = $('#settings').classList.contains('is-open');
    if (e.key === 'Escape') {
      if (suggestionsOpen()) { closeSuggestions(); return; }
      if (settingsOpen) closeSettings();
      else if (detailOpen) closeDetail();
      else api.hide();
      return;
    }
    if (settingsOpen) return;
    const typing = document.activeElement === $('#search');
    if (e.key === '/' && !typing && !detailOpen) { e.preventDefault(); $('#search').focus(); return; }
    if (typing && e.ctrlKey && e.key === 'Delete' && !$('#btn-clear-search-history').hidden) {
      e.preventDefault();
      clearRecentSearches();
      return;
    }
    if (typing && suggestionsOpen() && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      if (suggestIndex === -1) suggestIndex = e.key === 'ArrowDown' ? 0 : suggestList.length - 1;
      else suggestIndex = (suggestIndex + (e.key === 'ArrowDown' ? 1 : -1) + suggestList.length) % suggestList.length;
      paintSuggestionActive();
      return;
    }
    if (e.key === 'Enter') {
      if (e.repeat && (typing || detailOpen)) { e.preventDefault(); return; }
      if (detailOpen && e.target instanceof HTMLButtonElement && $('#detail').contains(e.target)) return;
      if (detailOpen) applyCurrent();
      else if (typing) {
        e.preventDefault();
        if (S.aiMode) submitAiSearch();
        else if (suggestionsOpen() && suggestIndex >= 0) acceptSuggestion(suggestList[suggestIndex]);
        else submitSearch();
      }
      return;
    }
    if (detailOpen && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      e.preventDefault(); stepDetail(e.key === 'ArrowRight' ? 1 : -1); return;
    }
    if (typing) return;
    if (detailOpen && e.code === 'Space') {
      if (e.target instanceof HTMLButtonElement) return;
      e.preventDefault();
      $('#detail').classList.add('is-pure');
      return;
    }
    if (detailOpen && e.key === '0') {
      e.preventDefault();
      saveFraming(true);
      return;
    }
    if (e.key === 'Home' && !detailOpen) { e.preventDefault(); backToTop(); return; }
    const k = e.key.toLowerCase();
    if (k === 's') { toggleFav(); return; }
    if (k === 'r') { refresh(); return; }
    if (k === 'c') { clearFilters(); return; }
    if (k === 'f') { requestWindowMode(); return; }
    if (k === 'd' && detailOpen) { saveImageAs(); return; }
  });
  document.addEventListener('keyup', e => {
    if (e.code === 'Space') $('#detail').classList.remove('is-pure');
  });
  window.addEventListener('blur', () => {
    $('#detail').classList.remove('is-pure', 'is-framing');
  });
  window.addEventListener('wheel', e => {
    if (['#detail', '#settings', '#motion-library'].some(selector => $(selector).classList.contains('is-open'))) return;
    if (e.target instanceof Element && e.target.closest('#search-assist')) return;
    const grid = $('#grid');
    if (!(e.target instanceof Node) || !grid.contains(e.target)) grid.scrollTop += e.deltaY;
    if (e.deltaY > 0) queueWallhavenAutoLoad();
  }, { passive: true });
}

function bindApiEvents() {
  if (apiEventsBound) return;
  apiEventsBound = true;
  api.on('ai:progress', ({ id, result }) => {
    if (S.aiBusy && id === aiRequestId) updateAiResults(result);
  });
  api.on('wallpaper:applyProgress', stage => {
    const key = { download: 'downloadingWallpaper', prepare: 'preparingWallpaper', compose: 'composeWallpaper', write: 'applying', lock: 'applyLock' }[stage];
    if (applyingPreview && applyingPreview === S.previewImage && key) $('#receipt').textContent = t(key);
  });
  api.on('wallhaven:updated', updateWallhavenIndex);
  api.on('similar:hidden', revoked => {
    if (!similarTicket || similarTicket.generation > revoked.generation) return;
    similarTicket = null;
    similarRequest++;
    $('#similar-grid').replaceChildren();
    const dialog = $('#similar-dialog');
    if (dialog.open) dialog.close();
  });
  api.on('wallhaven:access-changed', receiveWallhavenAccess);
  api.on('bootstrap:ready', d => {
    updateRecovery(d);
    if (d.settings) S.settings = Object.assign({}, S.settings, d.settings);
    if (!d.loading) updateCatalog(d, { preserveOrder: true });
  });
  api.on('wallpaper:changed', p => {
    updateRecovery(p);
    if ('background' in p) {
      paperRevision++;
      setPaper(p.background);
    }
    if (p.verification?.ok) { S.status = p.verification; paintEngineStatus(); }
    if (p.history) {
      S.history = p.history;
      if (S.scope === 'history') renderSearch();
    }
  });
  api.on('displays:removed', invalidateDisplaySelection);
  api.on('displays:changed', status => {
    if (status && (status.removalRevision ?? 0) < removalRevision) return;
    if (status) updateRecovery(status);
    if (displayQuery) {
      displayQuery.notice = status;
      if (status?.ok) {
        const active = activeDisplays(status);
        const emptyLayout = Array.isArray(status.monitors) && status.monitors.every(m => m?.active === false);
        if (S.monitorId != null && (validDisplays(active) || emptyLayout) && !active.some(m => m.id === S.monitorId)) {
          targetDisconnected = true;
          paintModeSelection();
          paintPreview();
          paintSide();
        }
        return;
      }
    }
    receiveDisplays(status);
  });
  api.on('tray:command', p => {
    if (p.type !== 'favorite') return;
    updateFavorites(p.favorites, p.id);
    toast(p.favorited ? t('savedToast') : t('removed'));
  });
  api.on('sources:updated', refresh);
}

function updateWallhavenIndex({ added, status, replace }) {
  if (!status) return;
  if (S.credentials.wallhaven && /HTTP (401|403)\b/.test(status.error || '') &&
      $('#settings').classList.contains('is-open')) {
    $('#rating-status').textContent = t('ratingDenied');
  }
  const sources = S.sources.map(source => source.id === status.id ? status : source);
  if (replace) {
    updateCatalog({ items: added.concat(S.items.filter(item => item.source !== 'wallhaven')), sources },
      { preserveOrder: true });
    return;
  }
  S.sources = sources;
  const fresh = added.filter(item => !indexedItems.has(item.id));
  for (const item of fresh) indexedItems.set(item.id, item);
  S.items = S.items.concat(fresh);
  renderSearch(true);
  if (fresh.length) refreshSuggestions();
}

/* Stage scaling must NEVER wait on the network bootstrap. */
layout();
window.addEventListener('resize', layout);

/* Pointer-linked title tracking, identical in fullscreen and window. */
(function bindLogoMotion() {
  const logo = $('#logotype');
  document.addEventListener('mousemove', e => {
    const r = logo.getBoundingClientRect();
    if (!r.width) return;
    const nx = Math.max(-1, Math.min(1, (e.clientX - (r.left + r.width / 2)) / (r.width / 2)));
    logo.style.setProperty('--logo-shift', (nx * 0.014).toFixed(4) + 'em');
  });
})();

boot().catch(e => {
  $('#fatal').classList.add('is-on');
  $('#fatal-detail').textContent = String(e.message || e);
});
