'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { compileFunction } = require('node:vm');
const { setImmediate: turn } = require('node:timers/promises');
const { harness, monitors, source } = require('../test-support/renderer');

function state(kind, confirmationId, backupAvailable) {
  return { undoAvailable: kind === 'pending', pendingRecovery: kind === 'pending',
    desktopRecovery: { kind, confirmationId, backupAvailable } };
}

function studio(overrides = {}) {
  const calls = [], replies = [];
  let bridge;
  const electron = {
    contextBridge: { exposeInMainWorld(_name, api) { bridge = api; } },
    ipcRenderer: { invoke(channel, payload) {
      calls.push({ channel, payload: structuredClone(payload) });
      if (channel === 'desktop:finishRecovery' || channel === 'desktop:undo') {
        const next = Promise.withResolvers();
        replies.push(next);
        return next.promise;
      }
      return Promise.resolve({ ok: true });
    } }
  };
  compileFunction(source('preload.js'), ['require'])(() => electron);
  const h = harness({ readStatus: async () => ({ ok: true, monitors }),
    undoWallpaper: bridge.undoWallpaper, finishDesktopRecovery: bridge.finishDesktopRecovery,
    apply: bridge.apply, saveImageAs: bridge.saveImageAs, saveDesktopProfile: bridge.saveDesktopProfile,
    restoreDesktopProfile: bridge.restoreDesktopProfile, ...overrides });
  const dialog = h.$('#recovery-dialog');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const notice = h.events.get('wallpaper:changed');
  const click = id => h.$('#' + id).fire('click');
  return { ...h, calls, replies, dialog, notice, click };
}

test('damaged bootstrap keeps the gallery and original export usable while desktop writes wait for a verified archive', async () => {
  const bootstrap = Promise.withResolvers();
  const h = studio({ bootstrap: () => bootstrap.promise, startSources() {}, readStartupPaper: async () => null });
  // The shared harness has already registered these DOM listeners.
  h.run('bind = () => {}; bindWindowDrag = () => {};');
  h.document.body = h.$('body');
  bootstrap.resolve({ ...state('damaged', 'bad', false), items: [{ id: 'local', title: 'Local', source: 'local' }] });
  await turn();
  assert.ok(!h.$('#fatal').classList.contains('is-on'), h.$('#fatal-detail').textContent);
  assert.equal(h.state.items[0].id, 'local');
  assert.equal(h.$('#gallery-recovery').hidden, false);
  assert.match(h.$('#gallery-recovery').textContent, /日志损坏/);
  h.click('gallery-recovery');
  assert.match(h.$('#recovery-description').textContent, /仍需备份/);
  h.click('recovery-cancel');
  assert.equal(h.calls.length, 0);
  await h.open('local')[1].onload();
  assert.equal(h.$('#apply-bar').disabled, true);
  assert.equal(h.$('#btn-export-framed').disabled, false);
  assert.equal(h.$('#btn-undo-wallpaper').hidden, true);
  h.click('apply-bar');
  h.click('btn-undo-wallpaper');
  h.click('btn-save-desktop-profile');
  h.click('btn-restore-desktop-profile');
  h.document.fire('keydown', { key: 'd' });
  assert.deepEqual(h.calls.map(c => c.channel), ['item:saveAs']);
  assert.equal(h.calls[0].payload.id, 'local');
  h.click('btn-finish-recovery');
  h.click('recovery-confirm');
  h.click('recovery-confirm');
  assert.equal(h.replies.length, 1);
  assert.deepEqual(h.calls.at(-1), { channel: 'desktop:finishRecovery', payload: { kind: 'damaged', confirmationId: 'bad' } });
  h.replies[0].resolve({ ok: false, error: '备份写入失败', ...state('damaged', 'bad', false) });
  await turn();
  assert.equal(h.$('#apply-bar').disabled, true);
  assert.match(h.$('#recovery-note').textContent, /备份写入失败/);
  h.notice(state('damaged', 'bad', true));
  h.click('btn-finish-recovery');
  assert.match(h.$('#recovery-description').textContent, /已备份/);
  h.click('recovery-confirm');
  h.replies[1].resolve({ ok: true, ...state('none') });
  await turn();
  assert.equal(h.$('#apply-bar').disabled, false);
});

test('only the transaction in the confirmation dialog may be finished; later events supersede an in-flight receipt', async () => {
  const h = studio();
  await h.open('local')[1].onload();
  h.notice(state('pending', 'first'));
  assert.equal(h.$('#btn-finish-recovery').textContent, '保留当前桌面并结束恢复');
  assert.equal(h.$('#btn-undo-wallpaper').textContent, '继续恢复');
  h.click('btn-finish-recovery');
  assert.equal(h.calls.length, 0);
  h.notice(state('damaged', 'replacement', true));
  assert.equal(h.dialog.open, false);
  h.click('recovery-confirm');
  assert.equal(h.calls.length, 0);
  h.notice(state('pending', 'second'));
  h.click('gallery-recovery');
  h.click('recovery-confirm');
  h.click('gallery-recovery');
  h.click('recovery-confirm');
  h.click('btn-undo-wallpaper');
  assert.deepEqual(h.calls, [{ channel: 'desktop:finishRecovery', payload: { kind: 'pending', confirmationId: 'second' } }]);
  h.notice(state('none'));
  h.notice(state('damaged', 'third', true));
  h.replies[0].resolve({ ok: true, ...state('none') });
  await turn();
  assert.equal(h.$('#apply-bar').disabled, true);
  assert.match(h.$('#recovery-note').textContent, /损坏/);
  assert.equal(h.$('#receipt').textContent, '');
});

test('a selected secondary display disappearing and returning inside one query still requires explicit reselection', async () => {
  const h = studio();
  await h.open('original')[1].onload();
  h.click('btn-monitor');
  h.click('btn-monitor');
  assert.equal(h.state.monitorId, 'portrait');
  const pending = Promise.withResolvers();
  h.window.wsp.readStatus = () => pending.promise;
  const query = h.run('confirmDisplays(true)');
  h.events.get('displays:changed')({ ok: true, monitors: [monitors[0]] });
  assert.match(h.$('#btn-monitor').textContent, /目标已断开/);
  h.events.get('displays:changed')({ ok: true, monitors });
  pending.resolve({ ok: true, monitors });
  await query;
  assert.match(h.$('#btn-monitor').textContent, /目标已断开/);
  assert.equal(h.$('#apply-bar').disabled, true);
  h.click('apply-bar');
  assert.equal(h.calls.length, 0);
  h.click('btn-monitor');
  assert.equal(h.$('#apply-bar').disabled, false);
  assert.equal(h.state.monitorId, 'portrait');
});

test('undo and failed apply distinguish each observed screen, including unchanged and unverified screens', async () => {
  const rows = [
    { id: 'primary', status: 'restored' }, { id: 'portrait', status: 'external' },
    { id: 'desk-left', status: 'original' }, { id: 'offline', status: 'unverified' },
    { id: 'older-display', status: 'unrecognized' }
  ];
  const h = studio({ apply: async () => ({ ok: false, stage: 'write', rollback: false,
    observations: rows, ...state('pending', 'first') }) });
  await h.open('local')[1].onload();
  await h.run('applyCurrent()');
  const receipt = h.$('#receipt');
  function check() {
    for (const expected of ['01 · 已恢复原壁纸', '02 · 已保留外部修改', 'desk-left · 已是原壁纸，无需恢复',
      'offline · 恢复结果未确认', 'older-display · 恢复结果未确认']) assert.ok(receipt.textContent.includes(expected), receipt.textContent);
    assert.doesNotMatch(receipt.textContent, /已恢复上次桌面壁纸/);
  }
  check();
  h.click('btn-undo-wallpaper');
  assert.equal(h.calls.at(-1).channel, 'desktop:undo');
  h.notice(state('none'));
  h.replies[0].resolve({ ok: true, rollback: false, observations: rows, ...state('none') });
  await turn();
  check();
  assert.equal(h.$('#apply-bar').disabled, false);
});

test('continue uses undo and keeps recovery available after a partial retry; a late status query cannot unlock it', async () => {
  const h = studio();
  await h.open('local')[1].onload();
  const pending = Promise.withResolvers();
  h.window.wsp.readStatus = () => pending.promise;
  const query = h.run('confirmDisplays(true)');
  h.notice(state('pending', 'p1'));
  h.click('gallery-recovery');
  h.click('recovery-continue');
  h.click('recovery-continue');
  assert.deepEqual(h.calls.map(c => c.channel), ['desktop:undo']);
  const observation = { id: 'portrait', status: 'unverified' };
  h.notice(state('pending', 'p2'));
  h.replies[0].resolve({ ok: false, error: 'incomplete', rollback: false, observations: [observation], ...state('pending', 'p2') });
  await turn();
  pending.resolve({ ok: true, monitors, ...state('none') });
  await query;
  assert.match(h.$('#receipt').textContent, /02 · 恢复结果未确认/);
  assert.match(h.$('#recovery-note').textContent, /恢复未完成/);
  assert.equal(h.$('#apply-bar').disabled, true);
  assert.equal(h.$('#btn-undo-wallpaper').disabled, false);
  h.click('btn-finish-recovery');
  h.click('recovery-confirm');
  assert.equal(h.calls.at(-1).payload.confirmationId, 'p2');
  h.replies[1].resolve({ ok: true, ...state('none') });
  await turn();
});

test('damage pauses motion playback application while leaving a local preview available', async () => {
  let plays = 0, previews = 0;
  const h = studio({ motionLibrary: async () => ({ items: [], active: [] }),
    searchMotion: async () => [{ id: 'local-motion', title: 'Local' }],
    previewMotion: async () => { previews++; return 'blob:local'; },
    playMotion: async () => { plays++; return []; } });
  Object.assign(h.$('#motion-preview'), { pause() {}, load() {}, play: async () => {} });
  h.run(source('renderer/motion.js'));
  h.$('#motion-monitor').value = 'portrait';
  h.click('btn-motion');
  await turn();
  h.$('#motion-items').children[0].fire('click');
  await turn();
  assert.equal(previews, 1);
  assert.equal(h.$('#btn-motion-play').disabled, false);
  h.notice(state('damaged', 'bad', true));
  assert.equal(h.$('#btn-motion-play').disabled, true);
  assert.match(h.$('#motion-status').textContent, /恢复日志损坏/);
  h.click('btn-motion-play');
  assert.equal(plays, 0);
  h.notice(state('none'));
  assert.equal(h.$('#btn-motion-play').disabled, false);
});
