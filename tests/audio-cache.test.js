// Acceptance checks for TEXT2SPEAK-18: audio disk cache UI/background routing,
// additive constants and docs/source pins.
//
// - Constants: CACHE_MSG is additive, namespaced and disjoint from MSG.
// - background.js executed against a mocked `chrome` API: a fresh module
//   instance per test, with a fake native port capturing postMessage frames.
// - popup static pins (plus the pure formatCacheBytes helper evaluated in
//   isolation) and docs/source pins.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  CACHE_MSG,
  CONTEXT_MSG,
  ENGINES,
  MSG,
  PLAYBACK_MSG,
  TARGET,
} from '../lib/constants.js';
import { HOST_NAME } from '../lib/native.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// 1. constants: CACHE_MSG
// ---------------------------------------------------------------------------

test('CACHE_MSG: additive tts/cache/* message types disjoint from MSG/PLAYBACK_MSG/CONTEXT_MSG', () => {
  assert.deepEqual(CACHE_MSG, { STATS: 'tts/cache/stats', CLEAR: 'tts/cache/clear' });

  const values = Object.values(CACHE_MSG);
  assert.equal(new Set(values).size, values.length, 'CACHE_MSG values must be unique');
  for (const value of values) {
    assert.equal(typeof value, 'string');
    assert.match(value, /^tts\/cache\/[a-z]+$/u, `cache message type must be tts/cache/<name>: ${value}`);
  }

  const existing = new Set([
    ...Object.values(MSG),
    ...Object.values(PLAYBACK_MSG),
    ...Object.values(CONTEXT_MSG),
  ]);
  for (const value of values) {
    assert.ok(!existing.has(value), `CACHE_MSG value ${value} must not collide with an existing message`);
  }

  // CACHE_MSG is additive: the existing MSG key set must stay unchanged.
  assert.deepEqual(Object.keys(MSG).sort(), [
    'EVENT',
    'HELLO',
    'NATIVE_CONNECT',
    'NATIVE_FRAME',
    'NATIVE_SPEAK',
    'NATIVE_STATUS',
    'NATIVE_STOP',
    'NATIVE_VOICES',
    'NATIVE_WARM',
    'SPEAK',
    'STATUS',
    'STOP',
    'VOICES',
    'WARM',
  ]);
});

// ---------------------------------------------------------------------------
// 2. background.js runtime behavior against a mocked chrome + fake native port
// ---------------------------------------------------------------------------

function createChromeMock() {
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
    runtimeMessages: [],
    tabMessages: [],
    connectNative: [],
    offscreenCreated: [],
    menuCreated: [],
    menuRemovedAll: 0,
    menuUpdates: [],
    tabQueries: [],
  };

  const portListeners = { message: [], disconnect: [] };
  const port = {
    name: 'native',
    posted: [],
    disconnected: 0,
    postMessage(payload) {
      port.posted.push(payload);
    },
    disconnect() {
      port.disconnected += 1;
    },
    onMessage: { addListener: (fn) => portListeners.message.push(fn) },
    onDisconnect: { addListener: (fn) => portListeners.disconnect.push(fn) },
  };

  const chrome = {
    runtime: {
      id: 'test-extension-id',
      lastError: undefined,
      getURL: (p) => `chrome-extension://test-extension-id/${p}`,
      getContexts: async () => [],
      sendMessage: (message) => {
        calls.runtimeMessages.push(message);
        return Promise.resolve({ ok: true });
      },
      connectNative: (name) => {
        calls.connectNative.push(name);
        return port;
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
      createDocument: async (opts) => {
        calls.offscreenCreated.push(opts);
      },
      closeDocument: async () => {},
    },
    tabs: {
      query: async (query) => {
        calls.tabQueries.push(query);
        return [{ id: 7 }];
      },
      sendMessage: async (tabId, message) => {
        calls.tabMessages.push({ tabId, message });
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
    port,
    listeners,
    calls,
    emitMessage(frame) {
      for (const fn of [...portListeners.message]) fn(frame);
    },
    emitDisconnect() {
      for (const fn of [...portListeners.disconnect]) fn();
    },
  };
}

let backgroundImportCount = 0;
async function loadBackground(mock) {
  globalThis.chrome = mock.chrome;
  backgroundImportCount += 1;
  const url = new URL(`../background.js?cache-case=${backgroundImportCount}`, import.meta.url).href;
  return import(url);
}

const EXTENSION_SENDER = {
  id: 'test-extension-id',
  url: 'chrome-extension://test-extension-id/popup.html',
};

/** Dispatch a runtime message and resolve with sendResponse's value. */
function dispatchRuntimeMessage(mock, message, sender = {}, timeoutMs = 3_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('sendResponse was not called within the timeout'));
      }
    }, timeoutMs);
    for (const listener of mock.listeners.runtimeMessage) {
      listener(message, sender, (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      });
    }
  });
}

async function waitFor(predicate, label, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

test('background cache routing: CACHE_MSG.STATS posts cache_stats, resolves from the host frame and never relays it', async () => {
  const mock = createChromeMock();
  await loadBackground(mock);

  const pending = dispatchRuntimeMessage(
    mock,
    { target: TARGET.BACKGROUND, type: CACHE_MSG.STATS },
    EXTENSION_SENDER,
  );

  const request = await waitFor(
    () => mock.port.posted.find((frame) => frame.type === 'cache_stats'),
    'cache_stats frame posted to the native host',
  );
  assert.equal(typeof request.request_id, 'string');
  assert.ok(request.request_id.length > 0, 'cache_stats needs a request_id');
  assert.deepEqual(request, { type: 'cache_stats', request_id: request.request_id });
  assert.ok(mock.calls.connectNative.includes(HOST_NAME), 'background must connect to HOST_NAME');
  assert.ok(
    mock.port.posted.some((frame) => frame.type === 'ping'),
    'opening the native port must still send the initial ping',
  );

  const reply = {
    ok: true,
    request_id: request.request_id,
    cache_bytes: 2 * 1024 * 1024,
    cache_files: 3,
    cache_max_bytes: 256 * 1024 * 1024,
    cache_enabled: true,
  };
  mock.emitMessage(reply);
  assert.deepEqual(await pending, reply, 'sendResponse must receive the host payload as-is');

  await sleep(10);
  assert.equal(
    mock.calls.runtimeMessages.filter((m) => m?.type === MSG.NATIVE_FRAME).length,
    0,
    'a cache_stats reply must not be relayed as a NATIVE_FRAME',
  );
  assert.equal(mock.calls.runtimeMessages.length, 0, 'a cache_stats reply must not be broadcast to offscreen/UI');
});

test('background cache routing: CACHE_MSG.CLEAR posts clear_cache, resolves from the host frame and never relays it', async () => {
  const mock = createChromeMock();
  await loadBackground(mock);

  const pending = dispatchRuntimeMessage(
    mock,
    { target: TARGET.BACKGROUND, type: CACHE_MSG.CLEAR },
    EXTENSION_SENDER,
  );

  const request = await waitFor(
    () => mock.port.posted.find((frame) => frame.type === 'clear_cache'),
    'clear_cache frame posted to the native host',
  );
  assert.equal(typeof request.request_id, 'string');
  assert.ok(request.request_id.length > 0);
  assert.deepEqual(request, { type: 'clear_cache', request_id: request.request_id });

  const reply = {
    ok: true,
    request_id: request.request_id,
    cleared_bytes: 1234,
    cleared_files: 2,
  };
  mock.emitMessage(reply);
  assert.deepEqual(await pending, reply);

  await sleep(10);
  assert.equal(
    mock.calls.runtimeMessages.filter((m) => m?.type === MSG.NATIVE_FRAME).length,
    0,
    'a clear_cache reply must not be relayed as a NATIVE_FRAME',
  );
  assert.equal(mock.calls.runtimeMessages.length, 0);
});

test('background cache routing: an old-host error reply resolves the cache request without emitting a host-error event/frame', async () => {
  const mock = createChromeMock();
  await loadBackground(mock);

  const pending = dispatchRuntimeMessage(
    mock,
    { target: TARGET.BACKGROUND, type: CACHE_MSG.STATS },
    EXTENSION_SENDER,
  );
  const request = await waitFor(
    () => mock.port.posted.find((frame) => frame.type === 'cache_stats'),
    'cache_stats frame posted to the native host',
  );

  const errorReply = {
    ok: false,
    request_id: request.request_id,
    error: { code: 'UNKNOWN_TYPE', message: 'Loại yêu cầu không hỗ trợ' },
  };
  mock.emitMessage(errorReply);

  assert.deepEqual(await pending, errorReply, 'the error reply resolves the cache waiter as-is');
  await sleep(10);
  assert.equal(
    mock.calls.runtimeMessages.length,
    0,
    'the waiter must intercept the reply before onHostError relays an error frame/event',
  );
  assert.equal(mock.calls.tabMessages.length, 0, 'nothing may reach tabs');
});

test('background cache routing: non-extension senders get forbidden and nothing is posted to the host', async () => {
  const mock = createChromeMock();
  await loadBackground(mock);

  const untrustedSenders = [
    // A content script always reports its tab.
    { id: 'test-extension-id', tab: { id: 1 }, url: 'https://example.com' },
    // Wrong extension id.
    { id: 'someone-else', url: 'chrome-extension://test-extension-id/popup.html' },
    // Right id but a page outside this extension's origin.
    { id: 'test-extension-id', url: 'chrome-extension://other-extension-id/popup.html' },
  ];

  for (const sender of untrustedSenders) {
    for (const type of [CACHE_MSG.STATS, CACHE_MSG.CLEAR]) {
      const response = await dispatchRuntimeMessage(mock, { target: TARGET.BACKGROUND, type }, sender);
      assert.deepEqual(
        response,
        { ok: false, error: 'forbidden' },
        `untrusted sender ${JSON.stringify(sender)} must be rejected for ${type}`,
      );
    }
  }

  assert.equal(mock.calls.connectNative.length, 0, 'untrusted senders must not create a native port');
  assert.deepEqual(mock.port.posted, [], 'untrusted senders must not post anything to the host');
});

test('background cache routing: a port disconnect settles a pending cache request as ok:false without scheduling a reconnect', async () => {
  const mock = createChromeMock();
  await loadBackground(mock);

  const pending = dispatchRuntimeMessage(
    mock,
    { target: TARGET.BACKGROUND, type: CACHE_MSG.CLEAR },
    EXTENSION_SENDER,
  );
  const request = await waitFor(
    () => mock.port.posted.find((frame) => frame.type === 'clear_cache'),
    'clear_cache frame posted to the native host',
  );
  assert.deepEqual(request, { type: 'clear_cache', request_id: request.request_id });

  // "Host not found" takes the permanent markUnavailable path (no reconnect timer).
  mock.chrome.runtime.lastError = { message: 'Specified native messaging host not found.' };
  try {
    mock.emitDisconnect();
    const response = await pending;
    assert.equal(response.ok, false, `a disconnect must settle pending cache waiters as ok:false: ${JSON.stringify(response)}`);
    assert.equal(typeof response.error, 'string');
    assert.ok(response.error.length > 0, 'the settled failure must carry an error description');
  } finally {
    mock.chrome.runtime.lastError = undefined;
  }

  const connectsAtDisconnect = mock.calls.connectNative.length;
  await sleep(350);
  assert.equal(
    mock.calls.connectNative.length,
    connectsAtDisconnect,
    'a missing native host must not schedule a reconnect timer',
  );
  assert.equal(
    mock.calls.runtimeMessages.filter((m) => m?.type === MSG.NATIVE_FRAME).length,
    0,
    'a disconnected cache request must not produce a NATIVE_FRAME relay',
  );
});

// ---------------------------------------------------------------------------
// 3. popup static pins + pure formatCacheBytes helper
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

test('popup: audio cache card, clear button and engine options are wired to CACHE_MSG', () => {
  const html = read('popup.html');
  for (const id of ['audioCacheCard', 'cacheSize', 'clearAudioCache', 'cacheStatus']) {
    assert.match(html, new RegExp(`id=["']${id}["']`, 'u'), `popup.html must have #${id}`);
  }
  const buttonMatch = html.match(
    /<button[^>]*id=["']clearAudioCache["'][^>]*>([\s\S]*?)<\/button>/u,
  );
  assert.ok(buttonMatch, 'popup.html must have a <button id="clearAudioCache">');
  assert.match(buttonMatch[1], /Xóa cache audio/u, 'the clear button must be labelled "Xóa cache audio"');

  // No extra engine <option> sneaked into the select.
  const selectMatch = html.match(
    /<select[^>]*id=["']engineSelect["'][^>]*>([\s\S]*?)<\/select>/u,
  );
  assert.ok(selectMatch, 'popup.html must have #engineSelect');
  const optionValues = [...selectMatch[1].matchAll(/<option\s+value=["']([^"']+)["']/gu)].map(
    (match) => match[1],
  );
  assert.deepEqual(optionValues, ENGINES, 'popup.html must offer exactly the three ENGINES options');

  const js = read('popup.js');
  assert.match(
    js,
    /import\s*\{[\s\S]*?\bCACHE_MSG\b[\s\S]*?\}\s*from\s*['"]\.\/lib\/constants\.js['"]/u,
    'popup.js must import CACHE_MSG',
  );
  for (const fn of ['formatCacheBytes', 'renderCacheInfo', 'refreshCacheInfo', 'clearAudioCache', 'setCacheStatus']) {
    assert.match(js, new RegExp(`function\\s+${fn}\\s*\\(`, 'u'), `popup.js must define ${fn}`);
  }
  assert.match(js, /\$\(\s*'clearAudioCache'\s*\)/u, 'popup.js must look up #clearAudioCache');
  assert.match(
    js,
    /clearAudioCacheButton\.addEventListener\(\s*'click'\s*,[\s\S]{0,160}?clearAudioCache\s*\(\s*\)/u,
    'popup.js must bind a click handler on clearAudioCacheButton that calls clearAudioCache()',
  );
  assert.match(
    js,
    /warmUp\(\);\s*refreshCacheInfo\(\);/u,
    'popup init must refresh the cache card after warmUp()',
  );

  const refreshBody = extractFunctionSource(js, 'async function refreshCacheInfo() {');
  assert.match(refreshBody, /CACHE_MSG\.STATS/u, 'refreshCacheInfo must request CACHE_MSG.STATS');
  assert.match(refreshBody, /send\(\s*\{\s*type:\s*CACHE_MSG\.STATS\s*\}\s*\)/u);
  assert.match(refreshBody, /renderCacheInfo\(\s*response\s*\)/u);

  const renderBody = extractFunctionSource(js, 'function renderCacheInfo(response) {');
  assert.match(renderBody, /response\.ok\s*===\s*false/u, 'renderCacheInfo must handle an ok:false response');
  assert.match(renderBody, /response\.cache_enabled\s*===\s*false/u, 'renderCacheInfo must handle cache_enabled:false');
  assert.match(renderBody, /response\.cache_bytes/u);
  assert.match(renderBody, /response\.cache_files/u);
  assert.match(renderBody, /response\.cache_max_bytes/u);
  assert.match(renderBody, /formatCacheBytes\s*\(/u);

  const clearBody = extractFunctionSource(js, 'async function clearAudioCache() {');
  assert.match(clearBody, /CACHE_MSG\.CLEAR/u, 'clearAudioCache must send CACHE_MSG.CLEAR');
  assert.match(clearBody, /send\(\s*\{\s*type:\s*CACHE_MSG\.CLEAR\s*\}\s*\)/u);
  assert.match(clearBody, /clearAudioCacheButton\.disabled\s*=\s*true/u);
  assert.match(clearBody, /await\s+refreshCacheInfo\(\s*\)/u, 'clearAudioCache must refresh stats after clearing');
  assert.match(clearBody, /clearAudioCacheButton\.disabled\s*=\s*false/u);
  assert.match(clearBody, /setCacheStatus\s*\(/u);
  assert.match(clearBody, /response\.ok\s*===\s*false/u, 'clearAudioCache must surface an error response');

  assert.doesNotMatch(js, /\bconsole\s*\./u, 'popup.js must not log (no console.* calls)');
});

test('popup.js formatCacheBytes: pure formatter renders 0 / invalid bytes and MB values', () => {
  const js = read('popup.js');
  const fnSource = extractFunctionSource(js, 'function formatCacheBytes(bytes) {');
  const formatCacheBytes = new Function(`${fnSource}\nreturn formatCacheBytes;`)();

  assert.equal(formatCacheBytes(0), '0 MB');
  assert.equal(formatCacheBytes(-5), '0 MB');
  assert.equal(formatCacheBytes(null), '0 MB');
  assert.equal(formatCacheBytes(NaN), '0 MB');
  assert.equal(formatCacheBytes(undefined), '0 MB');
  assert.match(formatCacheBytes(2 * 1024 * 1024), /2(?:\.0+)?\s*MB/u);
  assert.match(formatCacheBytes(256 * 1024 * 1024), /256(?:\.0+)?\s*MB/u);
});

// ---------------------------------------------------------------------------
// 4. docs + source pins
// ---------------------------------------------------------------------------

function pythonMethod(source, name) {
  const lines = source.split(/\r?\n/u);
  const start = lines.findIndex((line) => new RegExp(`^ {4}def ${name}\\(`, 'u').test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^ {0,4}(def |class |\S)/u.test(lines[end])) end += 1;
  return lines.slice(start, end).join('\n');
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .split(/\r?\n/u)
    .filter((line) => !/^\s*\/\//u.test(line))
    .join('\n');
}

test('docs: README, docs/native-host.md and host/README document cache location, env, protocol, LRU/atomic and prefetch', () => {
  const readme = read('README.md');
  const nativeDoc = read('docs', 'native-host.md');
  const hostReadme = read('host', 'README.md');

  for (const [name, text] of [
    ['README.md', readme],
    ['docs/native-host.md', nativeDoc],
    ['host/README.md', hostReadme],
  ]) {
    assert.ok(
      text.includes('%LOCALAPPDATA%\\ReadAloudLite\\cache'),
      `${name} must document the cache directory %LOCALAPPDATA%\\ReadAloudLite\\cache`,
    );
    assert.match(text, /READALOUD_CACHE_MB/u, `${name} must document READALOUD_CACHE_MB`);
    assert.match(text, /cache_stats/u, `${name} must document cache_stats`);
    assert.match(text, /clear_cache/u, `${name} must document clear_cache`);
    assert.match(text, /\b256\b/u, `${name} must document the 256 MB default cap`);
    assert.match(text, /\bLRU\b/u, `${name} must document LRU eviction`);
    assert.match(text, /os\.replace/u, `${name} must document atomic os.replace writes`);
    assert.match(
      text,
      /(?:pre-?synth\w*|lookahead|prefetch)/iu,
      `${name} must document next-sentence prefetch/lookahead`,
    );
  }

  assert.ok(readme.includes('Xóa cache audio'), 'README.md must document the popup "Xóa cache audio" button');
  assert.ok(nativeDoc.includes('Xóa cache audio'), 'docs/native-host.md must document the popup "Xóa cache audio" button');
  assert.match(
    readme,
    /^##\s+[^\n]*TEXT2SPEAK-18[^\n]*$/mu,
    'README.md must have a TEXT2SPEAK-18 cache section',
  );

  assert.match(
    hostReadme,
    /never\b[\s\S]{0,40}sentence text/iu,
    'host/README.md must state cache file names never contain the sentence text',
  );
  assert.match(
    hostReadme,
    /sentence text[\s\S]{0,120}host\.log/iu,
    'host/README.md must state no sentence text/cache contents reach host.log',
  );
});

test('source pins: tts_engine.py, host.py and background.js implement the cached prefetch pipeline', () => {
  const engine = read('host', 'tts_engine.py');
  const host = read('host', 'host.py');
  const background = read('background.js');

  assert.match(engine, /^class DiskCache\b/mu, 'tts_engine.py must define class DiskCache');
  assert.match(engine, /os\.replace\(/u, 'DiskCache must write atomically via os.replace');
  assert.match(engine, /^def cache_key\b/mu, 'tts_engine.py must define cache_key');
  assert.match(
    engine,
    /^CACHE_DISK_BYTES\s*=\s*256\s*\*\s*1024\s*\*\s*1024\b/mu,
    'default disk cache cap must be 256 * 1024 * 1024',
  );

  const pcm = pythonMethod(engine, '_pcm');
  assert.ok(pcm, 'TtsEngine._pcm must exist');
  const diskGetAt = pcm.indexOf('self._disk.get(');
  const loadAt = pcm.indexOf('tts = self.load()');
  assert.ok(diskGetAt >= 0, '_pcm must check the disk cache');
  assert.ok(loadAt >= 0, '_pcm must load the model lazily');
  assert.ok(
    diskGetAt < loadAt,
    '_pcm must check the disk cache before self.load() so a hit survives a host restart',
  );

  assert.match(host, /^class SentencePrefetcher\b/mu, 'host.py must define class SentencePrefetcher');
  assert.match(host, /^PREFETCH_MAX_FRAMES\s*=\s*4\b/mu, 'prefetch queue cap must be 4 frames');
  const run = pythonMethod(host, '_run');
  assert.ok(run, 'Host._run must exist');
  const finallyAt = run.lastIndexOf('finally:');
  assert.ok(finallyAt >= 0, '_run must clean up in a finally block');
  assert.match(
    run.slice(finallyAt),
    /prefetcher\.stop\(\)/u,
    '_run must call prefetcher.stop() in finally so no producer outlives the job',
  );

  const code = stripComments(background);
  assert.match(
    code,
    /type:\s*'cache_stats'/u,
    "background.js must post a literal {type:'cache_stats'} request in real code",
  );
  assert.match(
    code,
    /type:\s*'clear_cache'/u,
    "background.js must post a literal {type:'clear_cache'} request in real code",
  );
});
