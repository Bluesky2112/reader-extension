// Acceptance checks for the host version handshake (TEXT2SPEAK-17).
//
// - Unit tests for parseHostVersion / compareHostVersions / evaluateHostVersion
//   and the MIN_HOST_VERSION / EXPECTED_HOST_VERSION constants.
// - Host source contract pins: tts_engine.py reports HOST_VERSION/HOST_BUILD,
//   host.py keeps PROTOCOL 1 and includes the additive version fields in both
//   the `pong` and the `status` frames (plus every historical status field).
// - background.js executed against a mocked `chrome` API: one fresh module
//   instance per case (unique query string) with a fake native messaging port,
//   asserting the relayed `host` event, the MSG.STATUS response, the speak
//   frames posted to the host and the one-shot "Host cũ — cần cập nhật" toast.
// - popup.html / popup.js / offscreen.js static pins, since those scripts are
//   bound to a real DOM / AudioContext.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  EXPECTED_HOST_VERSION,
  MIN_HOST_VERSION,
  MSG,
  TARGET,
  compareHostVersions,
  evaluateHostVersion,
  parseHostVersion,
} from '../lib/constants.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8');

// ---------------------------------------------------------------------------
// Version constants + pure helpers
// ---------------------------------------------------------------------------

test('host version constants: MIN_HOST_VERSION is 1.1.0 and EXPECTED mirrors it', () => {
  assert.equal(MIN_HOST_VERSION, '1.1.0');
  assert.equal(EXPECTED_HOST_VERSION, MIN_HOST_VERSION);
});

test('parseHostVersion: accepts MAJOR.MINOR.PATCH with optional v prefix and -/+ suffix', () => {
  assert.deepEqual(parseHostVersion('1.1.0'), [1, 1, 0]);
  assert.deepEqual(parseHostVersion('v2.3.4'), [2, 3, 4]);
  assert.deepEqual(parseHostVersion('V10.20.30'), [10, 20, 30]);
  assert.deepEqual(parseHostVersion('1.0.0-rc.1'), [1, 0, 0]);
  assert.deepEqual(parseHostVersion('1.2.3+build.5'), [1, 2, 3]);
  assert.deepEqual(parseHostVersion(' 1.4.0 '), [1, 4, 0]);
});

test('parseHostVersion: returns null for invalid, missing or non-string values', () => {
  for (const value of [
    null,
    undefined,
    123,
    {},
    ['1.1.0'],
    '',
    '   ',
    'v',
    '1.2',
    '1.2.3.4',
    '1.2.x',
    'abc',
    '1.2.3-',
    '-1.2.3',
  ]) {
    assert.equal(parseHostVersion(value), null, `should reject ${JSON.stringify(value)}`);
  }
});

test('compareHostVersions: orders versions, ignores v prefix, accepts tuples, null when invalid', () => {
  assert.equal(compareHostVersions('1.0.0', '1.1.0'), -1);
  assert.equal(compareHostVersions('1.1.0', '1.0.0'), 1);
  assert.equal(compareHostVersions('1.1.0', '1.1.0'), 0);
  assert.equal(compareHostVersions('v1.1.0', '1.1.0'), 0);
  assert.equal(compareHostVersions('1.1.0', '1.1.1'), -1);
  assert.equal(compareHostVersions([1, 2, 3], [1, 2, 4]), -1);
  assert.equal(compareHostVersions([2, 0, 0], '1.9.9'), 1);
  assert.equal(compareHostVersions('abc', '1.0.0'), null);
  assert.equal(compareHostVersions(null, '1.0.0'), null);
  assert.equal(compareHostVersions([1, 2], [1, 2, 0]), null);
  assert.equal(compareHostVersions([1, 2, 3.5], [1, 2, 4]), null);
});

test('evaluateHostVersion: ok / outdated / missing / invalid states and custom expected', () => {
  assert.deepEqual(evaluateHostVersion('1.1.0'), {
    status: 'ok',
    hostVersion: '1.1.0',
    expectedVersion: '1.1.0',
    outdated: false,
  });
  assert.equal(evaluateHostVersion('1.2.0').status, 'ok');
  assert.equal(evaluateHostVersion('1.2.0').outdated, false);
  assert.equal(evaluateHostVersion('1.0.0').status, 'outdated');
  assert.equal(evaluateHostVersion('1.0.0').outdated, true);
  assert.equal(evaluateHostVersion('1.0.9').status, 'outdated');
  assert.equal(evaluateHostVersion('0.9.9').outdated, true);

  for (const missing of [null, undefined, '', '   ']) {
    assert.deepEqual(evaluateHostVersion(missing), {
      status: 'missing',
      hostVersion: '',
      expectedVersion: '1.1.0',
      outdated: true,
    });
  }

  for (const invalid of ['abc', '1.2', '1.2.3.4']) {
    const result = evaluateHostVersion(invalid);
    assert.equal(result.status, 'invalid');
    assert.equal(result.hostVersion, invalid);
    assert.equal(result.expectedVersion, '1.1.0');
    assert.equal(result.outdated, true);
  }

  // Custom expected version wins when valid; an invalid expected falls back.
  assert.equal(evaluateHostVersion('1.0.0', '1.0.0').status, 'ok');
  assert.equal(evaluateHostVersion('1.0.0', '1.2.0').status, 'outdated');
  assert.equal(evaluateHostVersion('1.0.0', '1.2.0').expectedVersion, '1.2.0');
  const fallback = evaluateHostVersion('1.1.0', 'not-a-version');
  assert.equal(fallback.status, 'ok');
  assert.equal(fallback.expectedVersion, '1.1.0');
});

// ---------------------------------------------------------------------------
// Host source contract pins
// ---------------------------------------------------------------------------

function pythonDef(source, name) {
  const lines = source.split(/\r?\n/u);
  const start = lines.findIndex((line) => new RegExp(`^\\s*def ${name}\\(`, 'u').test(line));
  if (start < 0) return null;
  const indent = lines[start].match(/^\s*/u)[0].length;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (line.trim() && line.match(/^\s*/u)[0].length <= indent && /^\s*(?:def |class |\S)/u.test(line)) {
      break;
    }
    end += 1;
  }
  return lines.slice(start, end).join('\n');
}

test('tts_engine.py: HOST_VERSION matches MIN_HOST_VERSION and status() reports both fields', () => {
  const source = read('host/tts_engine.py');
  const versionMatch = source.match(/^HOST_VERSION\s*=\s*["']([^"']+)["']\s*$/mu);
  assert.ok(versionMatch, 'tts_engine.py must define HOST_VERSION');
  assert.equal(versionMatch[1], MIN_HOST_VERSION, 'HOST_VERSION must match lib/constants.js MIN_HOST_VERSION');

  const buildMatch = source.match(/^HOST_BUILD\s*=\s*["']([^"']+)["']\s*$/mu);
  assert.ok(buildMatch, 'tts_engine.py must define HOST_BUILD');
  assert.ok(buildMatch[1].trim().length > 0, 'HOST_BUILD must be non-empty');

  const status = pythonDef(source, 'status');
  assert.ok(status, 'tts_engine.py must define TtsEngine.status()');
  assert.match(status, /"host_version"\s*:\s*HOST_VERSION/u, 'status() must report host_version');
  assert.match(status, /"host_build"\s*:\s*HOST_BUILD/u, 'status() must report host_build');
  assert.match(status, /"model_loaded"\s*:/u, 'status() must keep the historical fields');
  assert.match(status, /"voice_id"\s*:/u, 'status() must keep the historical fields');
});

test('host.py: PROTOCOL stays 1, imports HOST_VERSION/HOST_BUILD and reports them in pong + status', () => {
  const source = read('host/host.py');
  assert.match(source, /^PROTOCOL\s*=\s*1\s*$/mu, 'the native protocol must stay 1');
  assert.doesNotMatch(source, /^HOST_VERSION\s*=/mu, 'host.py must not redefine HOST_VERSION locally');
  assert.doesNotMatch(source, /^HOST_BUILD\s*=/mu, 'host.py must not redefine HOST_BUILD locally');

  const importMatch = source.match(/from\s+tts_engine\s+import\s*\(([\s\S]*?)\)/u);
  assert.ok(importMatch, 'host.py must import constants from tts_engine');
  assert.match(importMatch[1], /\bHOST_VERSION\b/u);
  assert.match(importMatch[1], /\bHOST_BUILD\b/u);

  const pingAt = source.indexOf('if kind == "ping":');
  const statusAt = source.indexOf('if kind == "status":');
  const warmAt = source.indexOf('if kind == "warm":');
  assert.ok(pingAt >= 0 && statusAt > pingAt && warmAt > statusAt, 'host.py must route ping/status/warm');

  const pongBranch = source.slice(pingAt, statusAt);
  assert.match(pongBranch, /"protocol"\s*:\s*PROTOCOL/u);
  assert.match(pongBranch, /"host_version"\s*:\s*HOST_VERSION/u);
  assert.match(pongBranch, /"host_build"\s*:\s*HOST_BUILD/u);

  const statusBranch = source.slice(statusAt, warmAt);
  assert.match(statusBranch, /"host_version"\s*:\s*state\.get\("host_version",\s*HOST_VERSION\)/u);
  assert.match(statusBranch, /"host_build"\s*:\s*state\.get\("host_build",\s*HOST_BUILD\)/u);
  for (const field of ['model_loaded', 'model_loading', 'voice_id', 'queue_depth', 'in_flight', 'sample_rate', 'model']) {
    assert.match(statusBranch, new RegExp(`"${field}"\\s*:`, 'u'), `status must keep the historical "${field}" field`);
  }
});

// ---------------------------------------------------------------------------
// background.js integration against a mocked chrome API
// ---------------------------------------------------------------------------

const EXT_SENDER = {
  id: 'test-extension-id',
  url: 'chrome-extension://test-extension-id/popup.html',
};

function createBackgroundMock() {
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
  const calls = { tabMessages: [], runtimeMessages: [], ports: [] };
  let port = null;

  const chrome = {
    runtime: {
      id: 'test-extension-id',
      lastError: undefined,
      getURL: (relative) => `chrome-extension://test-extension-id/${relative}`,
      getContexts: async () => [],
      connectNative: (name) => {
        const messageListeners = [];
        const disconnectListeners = [];
        const created = {
          name,
          posted: [],
          postMessage(frame) {
            created.posted.push(frame);
          },
          disconnect() {
            for (const listener of disconnectListeners) listener();
          },
          onMessage: { addListener: (fn) => messageListeners.push(fn) },
          onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
          emit(frame) {
            for (const listener of messageListeners) listener(frame);
          },
        };
        port = created;
        calls.ports.push(created);
        return created;
      },
      sendMessage: (message) => {
        calls.runtimeMessages.push(message);
        return Promise.resolve({ ok: true });
      },
      onMessage: { addListener: (fn) => listeners.runtimeMessage.push(fn) },
      onConnect: { addListener: (fn) => listeners.runtimeConnect.push(fn) },
      onInstalled: { addListener: (fn) => listeners.onInstalled.push(fn) },
      onStartup: { addListener: (fn) => listeners.onStartup.push(fn) },
    },
    storage: {
      sync: {
        get: async (defaults) =>
          defaults && typeof defaults === 'object' && !Array.isArray(defaults) ? { ...defaults } : {},
        set: async () => {},
      },
      onChanged: { addListener: (fn) => listeners.storageChanged.push(fn) },
    },
    offscreen: {
      createDocument: async () => {},
      closeDocument: async () => {},
    },
    tabs: {
      query: async () => [{ id: 7 }],
      sendMessage: async (tabId, message) => {
        calls.tabMessages.push({ tabId, message });
        return { ok: true };
      },
      onActivated: { addListener: (fn) => listeners.tabActivated.push(fn) },
      onRemoved: { addListener: (fn) => listeners.tabRemoved.push(fn) },
    },
    contextMenus: {
      create() {},
      removeAll(callback) {
        if (typeof callback === 'function') callback();
        return Promise.resolve();
      },
      update: () => Promise.resolve(),
      onClicked: { addListener: (fn) => listeners.menuClicked.push(fn) },
    },
    commands: {
      onCommand: { addListener: (fn) => listeners.command.push(fn) },
    },
  };

  return { chrome, listeners, calls, getPort: () => port };
}

let backgroundImportCount = 0;
async function loadBackground() {
  const mock = createBackgroundMock();
  globalThis.chrome = mock.chrome;
  backgroundImportCount += 1;
  await import(new URL(`../background.js?host-version=${backgroundImportCount}`, import.meta.url).href);
  return mock;
}

function dispatchRuntimeMessage(mock, message, sender = EXT_SENDER) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`background did not answer ${message?.type} within 1000 ms`));
    }, 1000);
    const respond = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    for (const listener of mock.listeners.runtimeMessage) {
      listener(message, sender, respond);
    }
  });
}

const hostEvents = (mock) =>
  mock.calls.runtimeMessages.filter((message) => message?.target === TARGET.UI && message?.type === 'host');

const lastHostEvent = (mock) => hostEvents(mock).at(-1);

const speakFrames = (port) => port.posted.filter((frame) => frame?.type === 'speak');

test('background handshake: outdated host 1.0.0 relays fields, toasts once on first read, reading still works', async () => {
  const mock = await loadBackground();

  const connect = await dispatchRuntimeMessage(mock, {
    target: TARGET.BACKGROUND,
    type: MSG.NATIVE_CONNECT,
  });
  assert.equal(connect.ok, true, 'NATIVE_CONNECT must open the port');
  assert.equal(connect.expectedHostVersion, MIN_HOST_VERSION);
  assert.equal(connect.hostVersionStatus, 'unknown', 'no version is reported before any host frame');
  assert.equal(connect.hostOutdated, false);

  const port = mock.getPort();
  assert.ok(port, 'chrome.runtime.connectNative must have been called');
  assert.equal(port.posted[0]?.type, 'ping', 'every connect starts with a ping');

  port.emit({
    ok: true,
    type: 'pong',
    protocol: 1,
    host_version: '1.0.0',
    host_build: '2025-01-01',
    model: 'vieneu-v3-turbo',
  });

  const event = lastHostEvent(mock);
  assert.ok(event, 'pong must relay a host event to the UI');
  assert.equal(event.hostVersion, '1.0.0');
  assert.equal(event.hostBuild, '2025-01-01');
  assert.equal(event.expectedHostVersion, '1.1.0');
  assert.equal(event.hostVersionStatus, 'outdated');
  assert.equal(event.hostOutdated, true);
  assert.equal(event.protocol, 1);

  const status = await dispatchRuntimeMessage(mock, {
    target: TARGET.BACKGROUND,
    type: MSG.STATUS,
  });
  assert.equal(status.ok, true);
  assert.equal(status.host.hostVersion, '1.0.0');
  assert.equal(status.host.hostBuild, '2025-01-01');
  assert.equal(status.host.expectedHostVersion, '1.1.0');
  assert.equal(status.host.hostVersionStatus, 'outdated');
  assert.equal(status.host.hostOutdated, true);
  assert.equal(status.native.hostVersion, '1.0.0');
  assert.equal(status.native.hostBuild, '2025-01-01');
  assert.equal(status.native.expectedHostVersion, '1.1.0');
  assert.equal(status.native.hostVersionStatus, 'outdated');
  assert.equal(status.native.hostOutdated, true);

  const beforeToast = mock.calls.tabMessages.length;
  const first = await dispatchRuntimeMessage(mock, {
    target: TARGET.BACKGROUND,
    type: MSG.NATIVE_SPEAK,
    request_id: 'req-1',
    tabId: 7,
    text: 'Xin chào.',
  });
  assert.equal(first.ok, true, 'an outdated host must still read');
  assert.deepEqual(
    speakFrames(port).map((frame) => ({ request_id: frame.request_id, text: frame.text })),
    [{ request_id: 'req-1', text: 'Xin chào.' }],
    'the speak frame must reach the host port',
  );
  assert.equal(mock.calls.tabMessages.length, beforeToast + 1, 'first read must toast exactly once');
  const toast = mock.calls.tabMessages.at(-1);
  assert.equal(toast.tabId, 7);
  assert.equal(toast.message.target, TARGET.UI);
  assert.equal(toast.message.type, 'toast');
  assert.ok(toast.message.message.includes('Host cũ — cần cập nhật'), `toast must say host is old: ${toast.message.message}`);
  assert.ok(toast.message.message.includes('1.0.0'), 'toast must name the reported host version');
  assert.ok(toast.message.message.includes('1.1.0'), 'toast must name the expected host version');

  const second = await dispatchRuntimeMessage(mock, {
    target: TARGET.BACKGROUND,
    type: MSG.NATIVE_SPEAK,
    request_id: 'req-2',
    tabId: 7,
    text: 'Câu hai.',
  });
  assert.equal(second.ok, true);
  assert.deepEqual(
    speakFrames(port).map((frame) => frame.request_id),
    ['req-1', 'req-2'],
    'the second read must also be posted to the host',
  );
  assert.equal(mock.calls.tabMessages.length, beforeToast + 1, 'the host-old toast must not repeat per sentence');
});

test('background handshake: current host 1.1.0 reports ok and never toasts', async () => {
  const mock = await loadBackground();
  await dispatchRuntimeMessage(mock, { target: TARGET.BACKGROUND, type: MSG.NATIVE_CONNECT });
  const port = mock.getPort();

  port.emit({
    ok: true,
    type: 'pong',
    protocol: 1,
    host_version: '1.1.0',
    host_build: '2026-12-16',
  });

  const event = lastHostEvent(mock);
  assert.equal(event.hostVersion, '1.1.0');
  assert.equal(event.hostBuild, '2026-12-16');
  assert.equal(event.expectedHostVersion, '1.1.0');
  assert.equal(event.hostVersionStatus, 'ok');
  assert.equal(event.hostOutdated, false);

  const status = await dispatchRuntimeMessage(mock, { target: TARGET.BACKGROUND, type: MSG.STATUS });
  assert.equal(status.host.hostVersion, '1.1.0');
  assert.equal(status.host.hostBuild, '2026-12-16');
  assert.equal(status.host.hostVersionStatus, 'ok');
  assert.equal(status.host.hostOutdated, false);
  assert.equal(status.native.hostVersion, '1.1.0');
  assert.equal(status.native.hostVersionStatus, 'ok');
  assert.equal(status.native.hostOutdated, false);

  const speak = await dispatchRuntimeMessage(mock, {
    target: TARGET.BACKGROUND,
    type: MSG.NATIVE_SPEAK,
    request_id: 'req-ok',
    tabId: 7,
    text: 'Xin chào.',
  });
  assert.equal(speak.ok, true);
  assert.equal(speakFrames(port).length, 1);
  assert.equal(mock.calls.tabMessages.length, 0, 'a current host must not show the update toast');
});

test('background handshake: version-less old host reports missing/outdated and toasts the missing-version notice', async () => {
  const mock = await loadBackground();
  await dispatchRuntimeMessage(mock, { target: TARGET.BACKGROUND, type: MSG.NATIVE_CONNECT });
  const port = mock.getPort();

  port.emit({ ok: true, type: 'pong', protocol: 1 });

  const event = lastHostEvent(mock);
  assert.equal(event.hostVersion, null);
  assert.equal(event.hostBuild, null);
  assert.equal(event.expectedHostVersion, '1.1.0');
  assert.equal(event.hostVersionStatus, 'missing');
  assert.equal(event.hostOutdated, true);

  const status = await dispatchRuntimeMessage(mock, { target: TARGET.BACKGROUND, type: MSG.STATUS });
  assert.equal(status.host.hostVersion, null);
  assert.equal(status.host.hostVersionStatus, 'missing');
  assert.equal(status.host.hostOutdated, true);
  assert.equal(status.host.expectedHostVersion, '1.1.0');
  assert.equal(status.native.hostVersion, null);
  assert.equal(status.native.hostVersionStatus, 'missing');
  assert.equal(status.native.hostOutdated, true);

  const speak = await dispatchRuntimeMessage(mock, {
    target: TARGET.BACKGROUND,
    type: MSG.NATIVE_SPEAK,
    request_id: 'req-missing',
    tabId: 7,
    text: 'Xin chào.',
  });
  assert.equal(speak.ok, true, 'a version-less host must still read');
  assert.equal(mock.calls.tabMessages.length, 1);
  const toast = mock.calls.tabMessages[0];
  assert.equal(toast.tabId, 7);
  assert.equal(toast.message.type, 'toast');
  assert.ok(toast.message.message.includes('Host cũ — cần cập nhật'));
  assert.ok(toast.message.message.includes('không báo phiên bản'));
});

test('background handshake: a newer status frame clears the outdated state before the first read', async () => {
  const mock = await loadBackground();
  await dispatchRuntimeMessage(mock, { target: TARGET.BACKGROUND, type: MSG.NATIVE_CONNECT });
  const port = mock.getPort();

  port.emit({
    ok: true,
    type: 'pong',
    protocol: 1,
    host_version: '1.0.0',
    host_build: '2025-01-01',
  });
  assert.equal(lastHostEvent(mock).hostOutdated, true);

  port.emit({
    ok: true,
    model_loaded: true,
    host_version: '1.1.0',
    host_build: '2026-12-16',
  });
  const event = lastHostEvent(mock);
  assert.equal(event.hostVersion, '1.1.0');
  assert.equal(event.hostBuild, '2026-12-16');
  assert.equal(event.expectedHostVersion, '1.1.0');
  assert.equal(event.hostVersionStatus, 'ok');
  assert.equal(event.hostOutdated, false);
  assert.equal(event.modelLoaded, true);
  assert.equal(event.state, 'ready');

  const speak = await dispatchRuntimeMessage(mock, {
    target: TARGET.BACKGROUND,
    type: MSG.NATIVE_SPEAK,
    request_id: 'req-updated',
    tabId: 7,
    text: 'Xin chào.',
  });
  assert.equal(speak.ok, true);
  assert.equal(speakFrames(port).length, 1);
  assert.equal(mock.calls.tabMessages.length, 0, 'no toast once the host reports a current version');
});

// ---------------------------------------------------------------------------
// Popup + offscreen static pins
// ---------------------------------------------------------------------------

test('popup.html: host warning banner and host status line exist with the expected Vietnamese copy', () => {
  const html = read('popup.html');
  for (const id of ['hostWarning', 'hostWarningDetail', 'hostStatus']) {
    assert.match(html, new RegExp(`id=["']${id}["']`, 'u'), `popup.html must have #${id}`);
  }
  assert.ok(html.includes('Host cũ — cần cập nhật'), 'popup.html must render the host-outdated banner text');
  assert.match(html, /id=["']hostWarning["'][^>]*\bhidden\b|\bhidden\b[^>]*id=["']hostWarning["']/u);
});

test('popup.js: evaluates host version, binds ids, renders banner/status and handles host events', () => {
  const js = read('popup.js');
  const importMatch = js.match(/import\s*\{([\s\S]*?)\}\s*from\s*['"]\.\/lib\/constants\.js['"]/u);
  assert.ok(importMatch, 'popup.js must import from lib/constants.js');
  assert.match(importMatch[1], /\bevaluateHostVersion\b/u, 'popup.js must import evaluateHostVersion');
  assert.match(importMatch[1], /\bEXPECTED_HOST_VERSION\b/u, 'popup.js must import EXPECTED_HOST_VERSION');

  for (const id of ['hostWarning', 'hostWarningDetail', 'hostStatus']) {
    assert.match(js, new RegExp(`\\$\\(\\s*['"]${id}['"]\\s*\\)`, 'u'), `popup.js must bind #${id}`);
  }
  assert.match(js, /function\s+renderHostVersion\s*\(/u);
  assert.ok(js.includes('Host cũ — cần cập nhật'), 'popup.js must render the host-outdated copy');
  for (const field of ['hostVersion', 'hostBuild', 'modelLoaded', 'expectedHostVersion']) {
    assert.match(js, new RegExp(`hostState\\.${field}\\b`, 'u'), `popup.js must read hostState.${field}`);
  }

  const renderAt = js.indexOf('function renderHostVersion');
  const renderEnd = js.indexOf('function renderEngine', renderAt);
  assert.ok(renderAt >= 0 && renderEnd > renderAt, 'renderHostVersion must precede renderEngine');
  const render = js.slice(renderAt, renderEnd);
  assert.match(render, /hostState\.hostOutdated/u, 'banner visibility must depend on hostOutdated');
  assert.match(render, /hostWarning\.hidden\s*=/u, 'renderHostVersion must toggle the banner');
  assert.match(render, /hostState\.modelLoaded/u, 'host status line must include the model state');

  const hostAt = js.indexOf("if (message.type === 'host')");
  assert.ok(hostAt >= 0, "popup.js must handle message.type === 'host'");
  const hostEnd = js.indexOf("if (message.type === 'voices')", hostAt);
  assert.ok(hostEnd > hostAt, 'host event handler must be followed by the voices handler');
  const hostBlock = js.slice(hostAt, hostEnd);
  assert.match(hostBlock, /hostVersion/u);
  assert.match(hostBlock, /expectedHostVersion/u);
  assert.match(hostBlock, /hostOutdated/u);
  assert.match(hostBlock, /hostVersionStatus/u);
});

test('offscreen.js: mirrors host version fields and tags NATIVE_SPEAK with the active tabId', () => {
  const js = read('offscreen.js');
  const importMatch = js.match(/import\s*\{([\s\S]*?)\}\s*from\s*['"]\.\/lib\/constants\.js['"]/u);
  assert.ok(importMatch, 'offscreen.js must import from lib/constants.js');
  assert.match(importMatch[1], /\bevaluateHostVersion\b/u);
  assert.match(importMatch[1], /\bEXPECTED_HOST_VERSION\b/u);

  assert.match(js, /hostVersion\s*:\s*null/u, 'offscreen native mirror must start with hostVersion null');
  assert.match(js, /hostBuild\s*:\s*null/u, 'offscreen native mirror must start with hostBuild null');
  assert.match(js, /message\.host_version/u, 'offscreen must parse host_version from pong/status frames');
  assert.match(js, /message\.host_build/u, 'offscreen must parse host_build from pong/status frames');
  assert.match(js, /function\s+hostVersionFields\s*\(/u, 'offscreen must mirror background hostVersionFields()');

  const statusAt = js.indexOf('async function handleStatus');
  assert.ok(statusAt >= 0, 'offscreen.js must define handleStatus');
  const statusEnd = js.indexOf('// Wiring', statusAt);
  assert.ok(statusEnd > statusAt);
  const statusBlock = js.slice(statusAt, statusEnd);
  const fieldUses = statusBlock.match(/hostVersionFields\(\)/gu) || [];
  assert.ok(fieldUses.length >= 2, 'handleStatus must include hostVersionFields() in both host and native snapshots');

  const speakAt = js.indexOf('type: MSG.NATIVE_SPEAK');
  assert.ok(speakAt >= 0, 'offscreen.js must send MSG.NATIVE_SPEAK');
  const speakBlock = js.slice(speakAt, speakAt + 500);
  assert.match(speakBlock, /tabId:\s*active\.tabId/u, 'NATIVE_SPEAK payload must carry tabId so the worker can toast the tab');
});
