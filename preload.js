'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const EVENTS = new Set(['similar:hidden', 'ai:progress', 'wallpaper:changed', 'wallpaper:applyProgress', 'tray:command', 'sources:updated', 'wallhaven:updated', 'wallhaven:access-changed', 'bootstrap:ready', 'window:resized', 'displays:removed', 'displays:changed', 'motion:active']);

contextBridge.exposeInMainWorld('wsp', {
  dragStart: () => ipcRenderer.send('window:dragStart'),
  dragMove: () => ipcRenderer.send('window:dragMove'),
  dragEnd: () => ipcRenderer.send('window:dragEnd'),
  bootstrap: () => ipcRenderer.invoke('app:bootstrap'),
  startSources: (onlyWallhaven = false) => ipcRenderer.send('sources:start', onlyWallhaven),
  readStartupPaper: () => ipcRenderer.invoke('wallpaper:startupPaper'),
  refreshSources: () => ipcRenderer.invoke('sources:refresh'),
  beginSimilar: () => ipcRenderer.sendSync('similar:begin'),
  similarCurrent: ticket => ipcRenderer.sendSync('similar:current', ticket),
  findSimilar: (reference, extra, filters, ticket = ipcRenderer.sendSync('similar:begin')) =>
    ipcRenderer.invoke('similar:find', { reference, extra, filters, ticket }),
  cancelSimilar: ticket => ipcRenderer.send('similar:cancel', ticket),
  cancelSources: () => ipcRenderer.send('sources:cancel'),
  searchSources: (query, genre, filters) => ipcRenderer.invoke('sources:search', { query, genre, filters }),
  aiSearch: (id, prompt, context) => ipcRenderer.invoke('ai:search', { id, prompt, context }),
  aiCancel: id => ipcRenderer.send('ai:cancel', id),
  aiTest: draft => ipcRenderer.invoke('ai:test', draft),
  wallhavenMore: (query, page, genre, filters, refresh = false) =>
    ipcRenderer.invoke('sources:wallhavenMore', { query, page, genre, filters, refresh }),
  apply: payload => ipcRenderer.invoke('item:apply', payload),
  measureWallpaperSource: item => ipcRenderer.invoke('wallpaper:measure-source', item),
  localFramingAsset: (id, localPath) => ipcRenderer.invoke('item:framing-asset', id, localPath),
  exportFramedWallpaper: payload => ipcRenderer.invoke('wallpaper:export-framed', payload),
  undoWallpaper: () => ipcRenderer.invoke('desktop:undo'),
  finishDesktopRecovery: ({ kind, confirmationId }) => ipcRenderer.invoke('desktop:finishRecovery', { kind, confirmationId }),
  exportBackup: framings => ipcRenderer.invoke('backup:export', framings),
  importBackup: (kind, framings) => ipcRenderer.invoke('backup:import', kind, framings),
  confirmBackup: token => ipcRenderer.invoke('backup:confirm', token),
  cancelBackup: token => ipcRenderer.invoke('backup:cancel', token),
  saveDesktopProfile: () => ipcRenderer.invoke('desktop:saveProfile'),
  restoreDesktopProfile: () => ipcRenderer.invoke('desktop:restoreProfile'),
  toggleFavorite: item => ipcRenderer.invoke('item:favorite', item),
  renameFavorite: (id, name) => ipcRenderer.invoke('item:renameFavorite', { id, name }),
  saveImageAs: item => ipcRenderer.invoke('item:saveAs', item),
  setWallhaven: (mask, key) => ipcRenderer.invoke('settings:wallhaven', { mask, key }),
  setSettings: patch => ipcRenderer.invoke('settings:set', patch),
  setCredentials: patch => ipcRenderer.invoke('credentials:set', patch),
  setAutoStart: enabled => ipcRenderer.invoke('settings:autostart', { enabled }),
  cacheInfo: () => ipcRenderer.invoke('cache:info'),
  cacheClear: () => ipcRenderer.invoke('cache:clear'),
  lockProbe: () => ipcRenderer.invoke('engine:lockProbe'),
  pickFolder: () => ipcRenderer.invoke('folders:pick'),
  readStatus: (force = false) => ipcRenderer.invoke('status:read', force),
  openExternal: url => ipcRenderer.invoke('shell:open', url),
  hide: () => ipcRenderer.invoke('window:hide', ipcRenderer.sendSync('window:generation')),
  setWindowMode: mode => ipcRenderer.invoke('window:setMode', { mode }),
  toggleWindowMode: () => ipcRenderer.invoke('window:toggleMode'),
  getWindowMode: () => ipcRenderer.invoke('window:mode'),
  motionLibrary: () => ipcRenderer.invoke('motion:library'),
  importMotion: () => ipcRenderer.invoke('motion:import'),
  searchMotion: (query, language) => ipcRenderer.invoke('motion:search', query, language),
  previewMotion: id => ipcRenderer.invoke('motion:preview', id),
  playMotion: (id, monitorId) => ipcRenderer.invoke('motion:play', { id, monitorId }),
  stopMotion: monitorId => ipcRenderer.invoke('motion:stop', monitorId),
  toggleFullscreen: () => ipcRenderer.invoke('window:toggleMode'),
  quit: () => ipcRenderer.invoke('window:quit'),
  on: (channel, fn) => {
    if (!EVENTS.has(channel)) return () => {};
    const listener = (_event, payload) => {
      fn(payload);
      if (channel === 'similar:hidden') ipcRenderer.send('similar:cleared', payload);
    };
    ipcRenderer.on(channel, listener);
    if (channel === 'similar:hidden') ipcRenderer.on('similar:before-show', listener);
    return () => {
      ipcRenderer.removeListener(channel, listener);
      if (channel === 'similar:hidden') ipcRenderer.removeListener('similar:before-show', listener);
    };
  }
});
