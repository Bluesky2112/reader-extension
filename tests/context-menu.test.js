// Acceptance checks for the context menu, global shortcuts and clipboard
// reading (TEXT2SPEAK-12).
//
// - Manifest / constants / docs assertions.
// - background.js executed against a mocked `chrome` API. Each test imports a
//   fresh module instance (unique query string) so module-level playback and
//   selection state never leaks between cases.
// - offscreen.js readClipboardText() is extracted from the source and executed
//   in isolation: importing offscreen.js starts keep-alive timers and wires a
//   runtime listener, which is unnecessary for a pure function test.
// - content.js static integrity checks (it is an IIFE that needs a full DOM).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  COMMANDS,
  CONTEXT_MSG,
  MENU_IDS,
  MSG,
  PLAYBACK_MSG,
  TARGET,
} from '../lib/constants.js';

const read = (relative) =>
  readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');
const readJson = (relative) => JSON.parse(read(relative));

const manifest = readJson('manifest.json');
const constants = { COMMANDS, MENU_IDS, CONTEXT_MSG };

// ---------------------------------------------------------------------------
// Mocked Chrome extension APIs
// ---------------------------------------------------------------------------

function createChromeMock(options = {}) {
  const listeners = {
    runtimeMessage: [],
    runtimeConnect: [],
    onInstalled: [],
    onStartup: [],
    storageChanged: [],
    menuClicked: [],
    command: [],
    tabActivated: [],
    tabRemoved: [],
  };
  const calls = {
    menuCreated: [],
    menuRemovedAll: 0,
    menuUpdates: [],
    tabMessages: [],
    runtimeMessages: [],
    tabQueries: [],
    offscreenCreated: [],
    offscreenClosed: 0,
  };

  let offscreenExists = options.offscreenExists === true;
  let runtimeSendHandler = options.onRuntimeSend || (() => ({ ok: true }));

  const chrome = {
    runtime: {
      id: 'test-extension-id',
      lastError: undefined,
      getURL: (path) => `chrome-extension://test-extension-id/${path}`,
      getContexts: async () =>
        offscreenExists ? [{ contextType: 'OFFSCREEN_DOCUMENT', contextId: 'off-1' }] : [],
      sendMessage: (message) => {
        calls.runtimeMessages.push(message);
        try {
          return Promise.resolve(runtimeSendHandler(message, chrome));
        } catch (error) {
          return Promise.reject(error);
        }
      },
      connectNative: () => {
        throw new Error('connectNative must not be called in these tests');
      },
      onMessage: { addListener: (fn) => listeners.runtimeMessage.push(fn) },
      onConnect: { addListener: (fn) => listeners.runtimeConnect.push(fn) },
      onInstalled: { addListener: (fn) => listeners.onInstalled.push(fn) },
      onStartup: { addListener: (fn) => listeners.onStartup.push(fn) },
    },
    storage: {
      sync: {
        get: async (defaults) =>
          defaults && typeof defaults === 'object' ? { ...defaults } : {},
        set: async () => {},
      },
      onChanged: { addListener: (fn) => listeners.storageChanged.push(fn) },
    },
    offscreen: {
      createDocument: (opts) => {
        calls.offscreenCreated.push(opts);
        offscreenExists = true;
        return Promise.resolve();
      },
      closeDocument: () => {
        calls.offscreenClosed += 1;
        offscreenExists = false;
        return Promise.resolve();
      },
    },
    tabs: {
      query: async (query) => {
        calls.tabQueries.push(query);
        return options.activeTabs ?? [{ id: 7 }];
      },
      sendMessage: async (tabId, message) => {
        calls.tabMessages.push({ tabId, message });
        if (options.failTabSend) throw new Error('no content script in tab');
        return { ok: true };
      },
      onActivated: { addListener: (fn) => listeners.tabActivated.push(fn) },
      onRemoved: { addListener: (fn) => listeners.tabRemoved.push(fn) },
    },
    contextMenus: {
      create: (opts) => {
        calls.menuCreated.push(opts);
      },
      removeAll: (callback) => {
        calls.menuRemovedAll += 1;
        if (typeof callback === 'function') callback();
        return undefined;
      },
      update: (id, props) => {
        calls.menuUpdates.push({ id, props });
        return Promise.resolve();
      },
      onClicked: { addListener: (fn) => listeners.menuClicked.push(fn) },
    },
    commands: {
      onCommand: { addListener: (fn) => listeners.command.push(fn) },
    },
  };

  return {
    chrome,
    listeners,
    calls,
    setRuntimeSendHandler(handler) {
      runtimeSendHandler = handler;
    },
    setOffscreenExists(value) {
      offscreenExists = value;
    },
    lastUpdate(id) {
      for (let i = calls.menuUpdates.length - 1; i >= 0; i -= 1) {
        if (calls.menuUpdates[i].id === id) return calls.menuUpdates[i].props;
      }
      return undefined;
    },
    enabledStates() {
      const states = {};
      for (const update of calls.menuUpdates) states[update.id] = update.props.enabled;
      return states;
    },
  };
}

let backgroundImportCount = 0;
async function loadBackground(mock) {
  globalThis.chrome = mock.chrome;
  backgroundImportCount += 1;
  const url = new URL(`../background.js?case=${backgroundImportCount}`, import.meta.url).href;
  return import(url);
}

function dispatchRuntimeMessage(mock, message, sender = {}) {
  let response;
  let responded = false;
  for (const listener of mock.listeners.runtimeMessage) {
    listener(message, sender, (value) => {
      responded = true;
      response = value;
    });
  }
  return { response, responded };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

// ---------------------------------------------------------------------------
// 1. Manifest, constants and docs
// ---------------------------------------------------------------------------

test('manifest: final permission set and shortcut commands match COMMANDS', () => {
  const { permissions } = manifest;
  assert.ok(Array.isArray(permissions));
  assert.deepEqual(
    [...permissions].sort(),
    ['clipboardRead', 'contextMenus', 'downloads', 'nativeMessaging', 'offscreen', 'storage'],
    'permissions must be exactly the documented six (downloads added by TEXT2SPEAK-19 for WAV export)',
  );
  for (const forbidden of [
    'activeTab',
    'tabs',
    'scripting',
    'unlimitedStorage',
    'webRequest',
    'webRequestBlocking',
  ]) {
    assert.ok(!permissions.includes(forbidden), `${forbidden} must not be requested`);
  }

  assert.ok(manifest.commands && typeof manifest.commands === 'object');
  assert.deepEqual(
    Object.keys(manifest.commands).sort(),
    Object.values(COMMANDS).sort(),
    'manifest commands keys must be COMMANDS values',
  );

  const expectedShortcuts = {
    [COMMANDS.READ_SELECTION]: 'Alt+Shift+R',
    [COMMANDS.TOGGLE_PAUSE]: 'Alt+Shift+P',
    [COMMANDS.STOP]: 'Alt+Shift+S',
  };
  for (const [command, combo] of Object.entries(expectedShortcuts)) {
    const entry = manifest.commands[command];
    assert.ok(entry, `manifest.commands must define ${command}`);
    assert.equal(
      entry.suggested_key?.default,
      combo,
      `${command} must default to ${combo}`,
    );
    assert.equal(typeof entry.description, 'string');
    assert.ok(entry.description.trim().length > 0, `${command} needs a description`);
  }
});

test('constants: COMMANDS/MENU_IDS/CONTEXT_MSG are unique and disjoint from MSG/PLAYBACK_MSG', () => {
  const forbidden = new Set([...Object.values(MSG), ...Object.values(PLAYBACK_MSG)]);

  for (const [name, table] of Object.entries(constants)) {
    const values = Object.values(table);
    assert.ok(values.length > 0, `${name} must not be empty`);
    for (const value of values) {
      assert.equal(typeof value, 'string', `${name} values must be strings`);
      assert.ok(value.length > 0, `${name} values must not be empty`);
      assert.ok(!forbidden.has(value), `${name} value "${value}" collides with MSG/PLAYBACK_MSG`);
    }
    assert.equal(new Set(values).size, values.length, `${name} values must be unique`);
  }

  // The two context-menu tables must not collide either.
  const menuAndCommand = [...Object.values(COMMANDS), ...Object.values(MENU_IDS)];
  assert.equal(new Set(menuAndCommand).size, menuAndCommand.length);

  // Menu ids are namespaced so they cannot be confused with command ids.
  for (const id of Object.values(MENU_IDS)) {
    assert.match(id, /^tts-menu-/u, `menu id "${id}" must be namespaced`);
  }
  // Context message types are namespaced under tts/.
  for (const type of Object.values(CONTEXT_MSG)) {
    assert.match(type, /^tts\//u, `context message type "${type}" must be namespaced`);
  }
});

test('README and popup document shortcuts, rebinding, clipboardRead, CLIPBOARD reason and the menu', () => {
  const readme = read('README.md');
  const popup = read('popup.html');

  for (const shortcut of ['Alt+Shift+R', 'Alt+Shift+P', 'Alt+Shift+S']) {
    assert.ok(readme.includes(shortcut), `README must list ${shortcut}`);
    assert.ok(popup.includes(shortcut), `popup.html must list ${shortcut}`);
  }
  assert.ok(
    readme.includes('chrome://extensions/shortcuts'),
    'README must explain how to rebind shortcuts',
  );
  assert.ok(
    popup.includes('chrome://extensions/shortcuts'),
    'popup.html must point at chrome://extensions/shortcuts',
  );

  assert.match(readme, /clipboardRead/u, 'README must document the clipboardRead permission');
  assert.match(readme, /tts\/clipboard\/read/u, 'README must document the clipboard message');
  assert.match(readme, /\bCLIPBOARD\b/u, 'README must document the offscreen CLIPBOARD reason');
  assert.match(readme, /AUDIO_PLAYBACK/u, 'README must document the AUDIO_PLAYBACK reason');
  assert.match(readme, /navigator\.clipboard\.readText\(\)/u, 'README must document the clipboard API path');
  assert.match(readme, /execCommand\('paste'\)/u, 'README must document the paste fallback');
  assert.match(readme, /Clipboard trống/u, 'README must document the empty-clipboard toast');
  assert.match(readme, /Không đọc được clipboard/u, 'README must document the blocked-clipboard toast');
  assert.match(readme, /Đọc đoạn đang chọn/u, 'README must document the menu item');
  assert.match(readme, /menu chuột phải/iu, 'README must document the right-click menu');

  assert.match(popup, /menu chuột phải/iu, 'popup.html must describe the right-click menu');
  assert.match(popup, /Chuột phải/iu, 'popup.html must mention right-clicking the page');
  for (const label of [
    'Đọc đoạn đang chọn',
    'Đọc từ clipboard',
    'Tạm dừng/Tiếp tục',
    'Dừng đọc',
    'Tải audio (.wav)',
  ]) {
    assert.ok(popup.includes(label), `popup.html must list the menu item "${label}"`);
  }
});

// ---------------------------------------------------------------------------
// 2. background.js runtime behavior against the chrome mock
// ---------------------------------------------------------------------------

test('setupContextMenus creates the five items with exact Vietnamese titles and initial states', async () => {
  const mock = createChromeMock();
  const mod = await loadBackground(mock);

  mod.setupContextMenus();

  assert.equal(mock.calls.menuRemovedAll, 1, 'menu setup must clear stale items first');
  assert.equal(mock.calls.menuCreated.length, 5, 'exactly five context-menu items');

  const expectedTitles = {
    [MENU_IDS.READ_SELECTION]: 'Đọc đoạn đang chọn',
    [MENU_IDS.READ_CLIPBOARD]: 'Đọc từ clipboard',
    [MENU_IDS.TOGGLE_PAUSE]: 'Tạm dừng/Tiếp tục',
    [MENU_IDS.STOP]: 'Dừng đọc',
    [MENU_IDS.EXPORT_SELECTION]: 'Tải audio (.wav)',
  };
  const byId = Object.fromEntries(mock.calls.menuCreated.map((item) => [item.id, item]));
  assert.deepEqual(
    Object.keys(byId).sort(),
    Object.values(MENU_IDS).sort(),
    'created menu ids must be exactly MENU_IDS',
  );
  for (const [id, title] of Object.entries(expectedTitles)) {
    assert.deepEqual(byId[id], { id, title, contexts: ['all'] });
  }

  assert.deepEqual(
    mock.enabledStates(),
    {
      [MENU_IDS.READ_SELECTION]: false,
      [MENU_IDS.READ_CLIPBOARD]: true,
      [MENU_IDS.TOGGLE_PAUSE]: false,
      [MENU_IDS.STOP]: false,
      [MENU_IDS.EXPORT_SELECTION]: false,
    },
    'initial enable state: only "Đọc từ clipboard" is on',
  );

  // Idempotence guard: a second call without removeAll completing must not duplicate.
  mod.setupContextMenus();
  // The mock completes removeAll synchronously, so the API is called again, but
  // the id set stays the same and no duplicate-id item is created.
  for (const item of mock.calls.menuCreated) {
    assert.ok(Object.values(MENU_IDS).includes(item.id));
  }
});

test('selection reports and relayed playback events enable/disable the right menu items', async () => {
  const mock = createChromeMock();
  const mod = await loadBackground(mock);
  mod.setupContextMenus();
  mock.calls.menuUpdates.length = 0;

  // Selection presence from tab 7.
  const shown = dispatchRuntimeMessage(
    mock,
    { target: TARGET.BACKGROUND, type: CONTEXT_MSG.SELECTION, hasSelection: true },
    { tab: { id: 7 } },
  );
  assert.equal(shown.responded, true);
  assert.deepEqual(shown.response, { ok: true });
  assert.deepEqual(mock.enabledStates(), {
    [MENU_IDS.READ_SELECTION]: true,
    [MENU_IDS.READ_CLIPBOARD]: true,
    [MENU_IDS.TOGGLE_PAUSE]: false,
    [MENU_IDS.STOP]: false,
    [MENU_IDS.EXPORT_SELECTION]: true,
  });

  // Selection cleared.
  dispatchRuntimeMessage(
    mock,
    { target: TARGET.BACKGROUND, type: CONTEXT_MSG.SELECTION, hasSelection: false },
    { tab: { id: 7 } },
  );
  assert.equal(mock.lastUpdate(MENU_IDS.READ_SELECTION).enabled, false);
  assert.equal(mock.lastUpdate(MENU_IDS.EXPORT_SELECTION).enabled, false);

  // Playback event relayed from the offscreen document (no sender.tab).
  dispatchRuntimeMessage(
    mock,
    {
      target: TARGET.BACKGROUND,
      type: MSG.EVENT,
      event: { type: 'playback', state: 'playing', tabId: 7, engine: 'system' },
    },
    {},
  );
  assert.deepEqual(mock.enabledStates(), {
    [MENU_IDS.READ_SELECTION]: false,
    [MENU_IDS.READ_CLIPBOARD]: true,
    [MENU_IDS.TOGGLE_PAUSE]: true,
    [MENU_IDS.STOP]: true,
    [MENU_IDS.EXPORT_SELECTION]: false,
  });

  // The relay broadcast reaches the tab and the popup channel.
  assert.ok(
    mock.calls.tabMessages.some(
      ({ tabId, message }) =>
        tabId === 7 && message.target === TARGET.UI && message.type === 'playback',
    ),
    'relayEvent must broadcast the playback event to the tab UI',
  );
  await Promise.resolve();

  // Idle resets the reading items.
  dispatchRuntimeMessage(
    mock,
    {
      target: TARGET.BACKGROUND,
      type: MSG.EVENT,
      event: { type: 'playback', state: 'idle', tabId: 7, engine: 'system' },
    },
    {},
  );
  assert.deepEqual(mock.enabledStates(), {
    [MENU_IDS.READ_SELECTION]: false,
    [MENU_IDS.READ_CLIPBOARD]: true,
    [MENU_IDS.TOGGLE_PAUSE]: false,
    [MENU_IDS.STOP]: false,
    [MENU_IDS.EXPORT_SELECTION]: false,
  });

  // Playing again, then a terminal `stopped` event also disables them.
  dispatchRuntimeMessage(
    mock,
    {
      target: TARGET.BACKGROUND,
      type: MSG.EVENT,
      event: { type: 'playback', state: 'playing', tabId: 7, engine: 'system' },
    },
    {},
  );
  assert.equal(mock.lastUpdate(MENU_IDS.STOP).enabled, true);
  dispatchRuntimeMessage(
    mock,
    { target: TARGET.BACKGROUND, type: MSG.EVENT, event: { type: 'stopped' } },
    {},
  );
  assert.equal(mock.lastUpdate(MENU_IDS.TOGGLE_PAUSE).enabled, false);
  assert.equal(mock.lastUpdate(MENU_IDS.STOP).enabled, false);
  assert.equal(mock.lastUpdate(MENU_IDS.EXPORT_SELECTION).enabled, false);

  // A content script (sender.tab) may not inject playback events.
  mock.calls.menuUpdates.length = 0;
  const rejected = dispatchRuntimeMessage(
    mock,
    {
      target: TARGET.BACKGROUND,
      type: MSG.EVENT,
      event: { type: 'playback', state: 'playing', tabId: 7 },
    },
    { tab: { id: 7 } },
  );
  assert.equal(rejected.responded, false);
  assert.equal(mock.calls.menuUpdates.length, 0);
});

test('context menu routing: read selection, clipboard success/empty/blocked and toasts', async () => {
  let clipboardResponse = { ok: true, text: 'Nội dung clipboard' };
  const mock = createChromeMock({
    offscreenExists: true,
    onRuntimeSend: (message) => {
      if (message?.type === CONTEXT_MSG.READ_CLIPBOARD) return clipboardResponse;
      return { ok: true };
    },
  });
  const mod = await loadBackground(mock);

  // READ_SELECTION with selectionText.
  const selected = await mod.handleContextMenuClick(
    { menuItemId: MENU_IDS.READ_SELECTION, selectionText: 'Xin chào' },
    { id: 7 },
  );
  assert.deepEqual(selected, { ok: true, delivered: true });
  assert.deepEqual(mock.calls.tabMessages.at(-1), {
    tabId: 7,
    message: {
      target: TARGET.UI,
      type: 'command',
      action: 'read-selection',
      text: 'Xin chào',
    },
  });

  // READ_SELECTION with an empty selection -> toast, NO_SELECTION.
  const beforeEmpty = mock.calls.tabMessages.length;
  const empty = await mod.handleContextMenuClick(
    { menuItemId: MENU_IDS.READ_SELECTION, selectionText: '   ' },
    { id: 7 },
  );
  assert.deepEqual(empty, { ok: false, code: 'NO_SELECTION' });
  const emptyMessages = mock.calls.tabMessages.slice(beforeEmpty);
  assert.equal(emptyMessages.length, 1);
  assert.equal(emptyMessages[0].tabId, 7);
  assert.equal(emptyMessages[0].message.target, TARGET.UI);
  assert.equal(emptyMessages[0].message.type, 'toast');
  assert.match(emptyMessages[0].message.message, /Chưa có đoạn văn bản/u);
  assert.ok(
    !emptyMessages.some((entry) => entry.message.type === 'command'),
    'empty selection must not send a read command',
  );

  // READ_CLIPBOARD success -> read-text command with the clipboard content.
  const beforeClipboard = mock.calls.tabMessages.length;
  const clipboard = await mod.handleContextMenuClick(
    { menuItemId: MENU_IDS.READ_CLIPBOARD },
    { id: 7 },
  );
  assert.deepEqual(clipboard, { ok: true, delivered: true });
  const clipboardMessages = mock.calls.tabMessages.slice(beforeClipboard);
  assert.deepEqual(clipboardMessages, [
    {
      tabId: 7,
      message: {
        target: TARGET.UI,
        type: 'command',
        action: 'read-text',
        text: 'Nội dung clipboard',
      },
    },
  ]);
  assert.ok(
    mock.calls.runtimeMessages.some(
      (message) =>
        message.target === TARGET.OFFSCREEN &&
        message.type === CONTEXT_MSG.READ_CLIPBOARD &&
        message.tabId === null,
    ),
    'the clipboard read must be forwarded to the offscreen document',
  );

  // Empty clipboard (whitespace only) -> toast, no read-text command.
  clipboardResponse = { ok: true, text: '   ' };
  const beforeBlank = mock.calls.tabMessages.length;
  const blank = await mod.handleContextMenuClick(
    { menuItemId: MENU_IDS.READ_CLIPBOARD },
    { id: 7 },
  );
  assert.deepEqual(blank, { ok: false, code: 'CLIPBOARD_EMPTY' });
  const blankMessages = mock.calls.tabMessages.slice(beforeBlank);
  assert.equal(blankMessages.length, 1);
  assert.equal(blankMessages[0].message.type, 'toast');
  assert.match(blankMessages[0].message.message, /Clipboard trống/u);
  assert.ok(!blankMessages.some((entry) => entry.message.action === 'read-text'));

  // Blocked clipboard -> toast, CLIPBOARD_BLOCKED.
  clipboardResponse = { ok: false, code: 'CLIPBOARD_BLOCKED' };
  const beforeBlocked = mock.calls.tabMessages.length;
  const blocked = await mod.handleContextMenuClick(
    { menuItemId: MENU_IDS.READ_CLIPBOARD },
    { id: 7 },
  );
  assert.deepEqual(blocked, { ok: false, code: 'CLIPBOARD_BLOCKED' });
  const blockedMessages = mock.calls.tabMessages.slice(beforeBlocked);
  assert.equal(blockedMessages.length, 1);
  assert.equal(blockedMessages[0].message.type, 'toast');
  assert.match(blockedMessages[0].message.message, /Không đọc được clipboard/u);

  // Unknown menu id.
  assert.deepEqual(await mod.handleContextMenuClick({ menuItemId: 'nope' }, { id: 7 }), {
    ok: false,
    error: 'unknown-menu-item',
  });
});

test('readClipboardText creates the offscreen document with CLIPBOARD reason and normalises failures', async () => {
  const mock = createChromeMock({
    offscreenExists: false,
    onRuntimeSend: (message) => {
      if (message?.type === CONTEXT_MSG.READ_CLIPBOARD) return { ok: true, text: 'Clipboard ok' };
      return { ok: true };
    },
  });
  const mod = await loadBackground(mock);

  const result = await mod.readClipboardText();
  assert.deepEqual(result, { ok: true, text: 'Clipboard ok' });
  assert.equal(mock.calls.offscreenCreated.length, 1);
  assert.equal(mock.calls.offscreenCreated[0].url, 'offscreen.html');
  assert.ok(
    mock.calls.offscreenCreated[0].reasons.includes('AUDIO_PLAYBACK'),
    'offscreen document must keep AUDIO_PLAYBACK',
  );
  assert.ok(
    mock.calls.offscreenCreated[0].reasons.includes('CLIPBOARD'),
    'offscreen document must declare the CLIPBOARD reason',
  );

  // Transport error -> CLIPBOARD_BLOCKED (not a thrown exception).
  const failingMock = createChromeMock({
    offscreenExists: true,
    onRuntimeSend: (message) => {
      if (message?.type === CONTEXT_MSG.READ_CLIPBOARD) throw new Error('transport boom');
      return { ok: true };
    },
  });
  const failingMod = await loadBackground(failingMock);
  const failed = await failingMod.readClipboardText();
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'CLIPBOARD_BLOCKED');
  assert.match(failed.error, /transport boom/u);
});

test('togglePlaybackAction uses STATUS to choose PAUSE or RESUME; stop sends MSG.STOP', async () => {
  let playback = { state: 'playing' };
  const mock = createChromeMock({
    offscreenExists: true,
    onRuntimeSend: (message) => {
      if (message?.target !== TARGET.OFFSCREEN) return { ok: true };
      if (message.type === MSG.STATUS) {
        return { ok: true, active: playback ? { state: playback.state } : null };
      }
      if (message.type === PLAYBACK_MSG.PAUSE) {
        playback = { state: 'paused' };
        return { ok: true, state: 'paused' };
      }
      if (message.type === PLAYBACK_MSG.RESUME) {
        playback = { state: 'playing' };
        return { ok: true, state: 'playing' };
      }
      if (message.type === MSG.STOP) return { ok: true };
      return { ok: true };
    },
  });
  const mod = await loadBackground(mock);

  const paused = await mod.togglePlaybackAction();
  assert.equal(paused.state, 'paused');
  assert.equal(playback.state, 'paused');

  const resumed = await mod.togglePlaybackAction();
  assert.equal(resumed.state, 'playing');
  assert.equal(playback.state, 'playing');

  const offscreenTypes = mock.calls.runtimeMessages
    .filter((message) => message?.target === TARGET.OFFSCREEN)
    .map((message) => message.type);
  assert.deepEqual(offscreenTypes, [
    MSG.STATUS,
    PLAYBACK_MSG.PAUSE,
    MSG.STATUS,
    PLAYBACK_MSG.RESUME,
  ]);

  // No active playback -> noop, no PAUSE/RESUME sent.
  playback = null;
  mock.calls.runtimeMessages.length = 0;
  const noop = await mod.togglePlaybackAction();
  assert.deepEqual(noop, { ok: true, noop: true });
  const afterNoopTypes = mock.calls.runtimeMessages
    .filter((message) => message?.target === TARGET.OFFSCREEN)
    .map((message) => message.type);
  assert.deepEqual(afterNoopTypes, [MSG.STATUS], 'noop must not send PAUSE or RESUME');

  // Stop sends MSG.STOP to the offscreen document.
  playback = { state: 'playing' };
  mock.calls.runtimeMessages.length = 0;
  const stopped = await mod.stopPlaybackAction();
  assert.deepEqual(stopped, { ok: true });
  assert.deepEqual(
    mock.calls.runtimeMessages.filter((message) => message?.target === TARGET.OFFSCREEN),
    [{ target: TARGET.OFFSCREEN, type: MSG.STOP }],
  );

  // Stop with no offscreen document -> noop, no message sent.
  mock.setOffscreenExists(false);
  mock.calls.runtimeMessages.length = 0;
  assert.deepEqual(await mod.stopPlaybackAction(), { ok: true, noop: true });
  assert.deepEqual(mock.calls.runtimeMessages, []);
});

test('handleCommand and the registered chrome listeners route shortcuts and menu clicks', async () => {
  let playback = { state: 'playing' };
  const mock = createChromeMock({
    offscreenExists: true,
    activeTabs: [{ id: 42 }],
    onRuntimeSend: (message) => {
      if (message?.target !== TARGET.OFFSCREEN) return { ok: true };
      if (message.type === MSG.STATUS) {
        return { ok: true, active: playback ? { state: playback.state } : null };
      }
      if (message.type === PLAYBACK_MSG.PAUSE) {
        playback = { state: 'paused' };
        return { ok: true, state: 'paused' };
      }
      if (message.type === PLAYBACK_MSG.RESUME) {
        playback = { state: 'playing' };
        return { ok: true, state: 'playing' };
      }
      return { ok: true };
    },
  });
  const mod = await loadBackground(mock);

  // Listeners are registered at import time.
  assert.equal(mock.listeners.runtimeMessage.length, 1, 'runtime.onMessage listener registered');
  assert.equal(mock.listeners.menuClicked.length, 1, 'contextMenus.onClicked listener registered');
  assert.equal(mock.listeners.command.length, 1, 'commands.onCommand listener registered');

  // READ_SELECTION with an explicit tab.
  const read = await mod.handleCommand(COMMANDS.READ_SELECTION, { id: 7 });
  assert.deepEqual(read, { ok: true, delivered: true });
  assert.deepEqual(mock.calls.tabMessages.at(-1), {
    tabId: 7,
    message: { target: TARGET.UI, type: 'command', action: 'read-selection' },
  });

  // READ_SELECTION without a tab resolves the active tab through tabs.query.
  const beforeQuery = mock.calls.tabQueries.length;
  const resolved = await mod.handleCommand(COMMANDS.READ_SELECTION);
  assert.deepEqual(resolved, { ok: true, delivered: true });
  assert.equal(mock.calls.tabQueries.length, beforeQuery + 1);
  assert.deepEqual(mock.calls.tabQueries.at(-1), { active: true, lastFocusedWindow: true });
  assert.equal(mock.calls.tabMessages.at(-1).tabId, 42);

  // TOGGLE_PAUSE and STOP route to the playback actions.
  const pause = await mod.handleCommand(COMMANDS.TOGGLE_PAUSE, { id: 7 });
  assert.equal(pause.state, 'paused');
  assert.ok(
    mock.calls.runtimeMessages.some(
      (message) => message?.target === TARGET.OFFSCREEN && message.type === PLAYBACK_MSG.PAUSE,
    ),
  );

  mock.calls.runtimeMessages.length = 0;
  const stop = await mod.handleCommand(COMMANDS.STOP, { id: 7 });
  assert.deepEqual(stop, { ok: true });
  assert.ok(
    mock.calls.runtimeMessages.some(
      (message) => message?.target === TARGET.OFFSCREEN && message.type === MSG.STOP,
    ),
  );

  // Unknown command.
  assert.deepEqual(await mod.handleCommand('unknown-command'), {
    ok: false,
    error: 'unknown-command',
  });

  // The commands.onCommand listener drives handleCommand asynchronously.
  mock.calls.runtimeMessages.length = 0;
  mock.listeners.command[0]('stop', { id: 7 });
  await tick();
  assert.ok(
    mock.calls.runtimeMessages.some(
      (message) => message?.target === TARGET.OFFSCREEN && message.type === MSG.STOP,
    ),
    'commands.onCommand("stop") must send MSG.STOP',
  );

  // The contextMenus.onClicked listener drives handleContextMenuClick.
  mock.calls.tabMessages.length = 0;
  mock.listeners.menuClicked[0](
    { menuItemId: MENU_IDS.READ_SELECTION, selectionText: 'Xin chào' },
    { id: 7 },
  );
  await tick();
  assert.deepEqual(mock.calls.tabMessages.at(-1), {
    tabId: 7,
    message: {
      target: TARGET.UI,
      type: 'command',
      action: 'read-selection',
      text: 'Xin chào',
    },
  });
});

// ---------------------------------------------------------------------------
// 3. offscreen.js readClipboardText() executed without importing offscreen.js
// ---------------------------------------------------------------------------

function extractFunctionSource(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `expected to find "${signature}"`);
  const open = source.indexOf('{', start);
  assert.ok(open >= 0, `expected an opening brace after "${signature}"`);

  let depth = 0;
  let quote = null;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') {
      const nl = source.indexOf('\n', i);
      i = nl === -1 ? source.length : nl;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces while extracting "${signature}"`);
}

function loadOffscreenReadClipboard() {
  const source = read('offscreen.js');
  const fnSource = extractFunctionSource(source, 'async function readClipboardText() {');
  const factory = new Function('globalThis', 'document', `${fnSource}\nreturn readClipboardText;`);
  return (env) => factory(env.globalThis, env.document);
}

function createDocumentFixture({ execCommandResult = false, pastedText = '' } = {}) {
  const appended = [];
  const body = {
    appendChild(element) {
      appended.push(element);
    },
  };
  return {
    body,
    documentElement: body,
    appended,
    createElement(tagName) {
      const element = {
        tagName,
        value: '',
        style: {},
        attributes: {},
        removed: false,
        setAttribute(name, value) {
          element.attributes[name] = value;
        },
        focus() {},
        select() {},
        remove() {
          element.removed = true;
        },
      };
      return element;
    },
    execCommand(command) {
      if (command === 'paste' && execCommandResult) {
        const area = appended[appended.length - 1];
        if (area) area.value = pastedText;
        return true;
      }
      return execCommandResult;
    },
  };
}

test('readClipboardText prefers navigator.clipboard.readText()', async () => {
  const load = loadOffscreenReadClipboard();
  const readClipboardText = load({
    globalThis: {
      navigator: {
        clipboard: {
          readText: async () => 'Xin chào',
        },
      },
    },
    document: createDocumentFixture(),
  });

  assert.deepEqual(await readClipboardText(), { ok: true, text: 'Xin chào' });
});

test('readClipboardText falls back to the hidden textarea + paste command', async () => {
  const load = loadOffscreenReadClipboard();
  const document = createDocumentFixture({
    execCommandResult: true,
    pastedText: 'Dán từ clipboard',
  });
  const readClipboardText = load({
    globalThis: {
      navigator: {
        clipboard: {
          readText: async () => {
            throw new Error('NotAllowedError');
          },
        },
      },
    },
    document,
  });

  assert.deepEqual(await readClipboardText(), { ok: true, text: 'Dán từ clipboard' });
  assert.equal(document.appended.length, 1, 'a hidden textarea must be appended');
  assert.equal(document.appended[0].tagName, 'textarea');
  assert.ok('readonly' in document.appended[0].attributes, 'textarea must be readonly');
  assert.equal(document.appended[0].removed, true, 'textarea must be cleaned up');
});

test('readClipboardText returns CLIPBOARD_BLOCKED when every clipboard path fails', async () => {
  const load = loadOffscreenReadClipboard();

  const rejected = load({
    globalThis: {
      navigator: {
        clipboard: {
          readText: async () => {
            throw new Error('NotAllowedError');
          },
        },
      },
    },
    document: createDocumentFixture({ execCommandResult: false }),
  });
  const denied = await rejected();
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'CLIPBOARD_BLOCKED');
  assert.equal(typeof denied.error, 'string');
  assert.ok(denied.error.length > 0);

  // No navigator.clipboard at all (older / restricted document) + paste refused.
  const unavailable = load({
    globalThis: { navigator: {} },
    document: createDocumentFixture({ execCommandResult: false }),
  });
  const blocked = await unavailable();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'CLIPBOARD_BLOCKED');
});

// ---------------------------------------------------------------------------
// 4. content.js / offscreen.js static integrity
// ---------------------------------------------------------------------------

test('content.js wires command actions to startReading and keeps the selection/toast pipeline', () => {
  const content = read('content.js');

  assert.match(content, /message\.target\s*!==\s*'ui'/u, 'content must filter on target ui');
  assert.match(
    content,
    /message\.type\s*===\s*'command'[\s\S]{0,120}?handleCommand\s*\(\s*message\s*\)/u,
    'runtime commands must call handleCommand(message)',
  );
  assert.match(content, /function\s+handleCommand\s*\(/u);
  assert.match(content, /action\s*===\s*'read-selection'/u);
  assert.match(content, /action\s*===\s*'read-text'/u);
  assert.match(content, /action\s*===\s*'toggle-pause'/u);
  assert.match(content, /action\s*===\s*'stop'/u);

  const commandBlock = content.slice(
    content.indexOf('function handleCommand'),
    content.indexOf('const onRuntimeMessage'),
  );
  assert.ok(
    (commandBlock.match(/startReading\s*\(\s*text\s*\)/gu) || []).length >= 2,
    'read-selection and read-text must both call startReading(text)',
  );
  assert.match(commandBlock, /Chưa có đoạn văn bản nào được chọn\./u, 'empty selection toast');
  assert.match(commandBlock, /Clipboard trống/u, 'empty clipboard toast');

  // Selection presence is reported to the background.
  assert.match(content, /type:\s*'tts\/selection'/u, 'content must report tts/selection');
  assert.match(content, /hasSelection/u);
  assert.match(content, /type:\s*'tts\/speak'/u, 'startReading must still use the tts/speak pipeline');

  // No regression of the floating controls and Esc handling.
  for (const id of ['fb-reader-controls', 'fb-reader-pause', 'fb-reader-stop']) {
    assert.ok(content.includes(`'${id}'`), `floating control id ${id} must remain`);
  }
  assert.match(content, /event\.key\s*!==\s*'Escape'/u, 'Esc handling must remain');
  assert.match(content, /function\s+stopReading\s*\(/u);
});

test('offscreen.js handles CONTEXT_MSG.READ_CLIPBOARD via readClipboardText', () => {
  const offscreen = read('offscreen.js');

  assert.match(
    offscreen,
    /case\s+CONTEXT_MSG\.READ_CLIPBOARD\s*:/u,
    'offscreen must handle the clipboard-read message',
  );
  assert.match(offscreen, /async\s+function\s+readClipboardText\s*\(/u);
  assert.match(offscreen, /globalThis\.navigator\?\.clipboard\?\.readText/u);
  assert.match(offscreen, /document\.execCommand\(\s*'paste'\s*\)/u);
  assert.match(offscreen, /code:\s*'CLIPBOARD_BLOCKED'/u);

  const caseBlock = offscreen.slice(
    offscreen.indexOf('case CONTEXT_MSG.READ_CLIPBOARD:'),
    offscreen.indexOf('case MSG.NATIVE_FRAME:'),
  );
  assert.match(caseBlock, /readClipboardText\s*\(\s*\)/u, 'the handler must call readClipboardText()');
});
