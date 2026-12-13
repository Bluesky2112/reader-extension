#!/usr/bin/env node
// Real-browser E2E: load the unpacked extension into Edge (Chromium), drive it
// over raw CDP, and prove the user-reported flow end to end:
//
//   load unpacked in a real Chromium (Edge) -> select text -> "Doc" button ->
//   it reads immediately via the native VieNeu host.
//
// Checks, in order:
//   1. the extension service worker is loaded from chrome-extension://<id>/;
//   2. content.js is injected on a normal http page;
//   3. a real selection + trusted mouseup shows the read button;
//   4. a trusted click starts a read and the native host really synthesised it
//      (`speak done ... frames=<n>` appended to host.log, frames >= 1);
//   5. playback ends, the UI returns to idle and no error toast was shown;
//   6. the popup lists the 25 VieNeu voices, defaults to "Adam bua", and
//      reports the native VieNeu engine;
//   7. picking another voice persists in chrome.storage.sync and the next read
//      logs `voice=<that voice>` in host.log.
//
// Zero npm dependencies: Node >= 22 `fetch` and global `WebSocket`.
//
// Usage:
//   node tests/e2e/edge-native.mjs            # headless=new (default)
//   node tests/e2e/edge-native.mjs --headed   # visible Edge, for a demo
//   E2E_HEADED=1 node tests/e2e/edge-native.mjs
//
// Environment overrides: EDGE_BIN, HOST_LOG.
// This script is run explicitly (npm run test:e2e), never by `npm test`.
//
// Exit code 0 on PASS and on SKIP (Edge or native runtime genuinely absent),
// 1 only on a real failure. Nothing is skipped once the browser is running.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// configuration (repo root and paths are resolved, never hardcoded)
// ---------------------------------------------------------------------------

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const EDGE =
  process.env.EDGE_BIN || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const HEADED = process.argv.includes('--headed') || process.env.E2E_HEADED === '1';
const HOST_NAME = 'com.readaloudlite.host';
const APP_DIR = path.join(process.env.LOCALAPPDATA || '', 'ReadAloudLite');
const HOST_LOG = process.env.HOST_LOG || path.join(APP_DIR, 'host.log');

const DEFAULT_VOICE = 'Adam bựa';
const VOICE_COUNT = 25;
// A random, variable-length tag makes the host.log `chars=<n>` of this run
// unique: another process on the machine (a smoke/protocol driver) may be
// appending to the same host.log, and an unrelated `speak done` must never be
// mistaken for this run's.
const RUN_TAG = `Mã kiểm tra ${Math.random().toString(36).slice(2, 8)}${'.'.repeat(
  1 + Math.floor(Math.random() * 5),
)}`;
const PARAGRAPH = `Xin chào, đây là bài kiểm tra giọng đọc. Bạn có nghe rõ không? ${RUN_TAG}`;

// A toast that explains a fallback/error means the native path did not work.
// The informational toast ("Đang nạp model VieNeu…") deliberately does not match.
const ERROR_TOAST = /lỗi|không đọc được|chưa cài|chưa kết nối|không kết nối|không nhận được phản hồi/iu;
const HOST_FAILURE =
  /speak failed|SYNTH_FAILED|job crashed|warm crashed|model load failed|BAD_FRAME|unknown voice_id|MODEL_MISSING|VOICES_MISSING/u;

// ---------------------------------------------------------------------------
// process state
// ---------------------------------------------------------------------------

const EVIDENCE = {
  mode: HEADED ? 'headed' : 'headless',
  browser: '',
  extensionId: '',
  extensionErrors: [],
  toastSamples: new Set(),
  hostDelta: '',
  lastDelta: '',
  speakLine: '',
  secondSpeakLine: '',
  profile: '',
  swUrl: '',
};
const TIMINGS = {};

let failures = 0;

class FatalCheck extends Error {}

const sleep = (msToSleep) => new Promise((resolve) => setTimeout(resolve, msToSleep));
const now = () => Date.now();
const ms = (value) => `${value} ms`;
const quote = (value) => String(value ?? '').replace(/\s+/gu, ' ').slice(0, 300);

function log(message) {
  process.stdout.write(`[e2e ${new Date().toISOString().slice(11, 19)}] ${message}\n`);
}

function checkFailed(label, detail) {
  failures += 1;
  process.stdout.write(`FAIL  ${label} - ${detail}\n`);
}

/** Record one PASS/FAIL line. `fn` returns the detail string shown on PASS. */
async function check(label, fn, { fatal = false } = {}) {
  const started = now();
  try {
    const detail = await fn();
    process.stdout.write(`PASS  ${label} (${ms(now() - started)})${detail ? ` - ${detail}` : ''}\n`);
    return true;
  } catch (error) {
    checkFailed(label, error?.message || String(error));
    if (fatal) throw new FatalCheck(label);
    return false;
  }
}

// ---------------------------------------------------------------------------
// small utilities
// ---------------------------------------------------------------------------

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** Same derivation as host/install.ps1: SHA-256 of the base64-decoded key. */
function deriveExtensionId() {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  if (!manifest.key) {
    throw new Error(
      'manifest.json has no "key": the extension id (and the native host allowed_origins) would depend on the install path',
    );
  }
  const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest();
  let id = '';
  for (let index = 0; index < 16; index += 1) {
    id += String.fromCharCode(97 + (digest[index] >> 4), 97 + (digest[index] & 15));
  }
  return id;
}

function fileSize(file) {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

function readFrom(file, offset) {
  try {
    const bytes = readFileSync(file);
    return bytes.subarray(Math.min(offset, bytes.length)).toString('utf8');
  } catch {
    return '';
  }
}

function logTail(lines = 12) {
  try {
    return readFileSync(HOST_LOG, 'utf8').split(/\r?\n/u).slice(-lines).join('\n');
  } catch {
    return '(host.log does not exist)';
  }
}

async function waitForVersion(port, edge, timeoutMs = 30_000) {
  const started = now();
  while (now() - started < timeoutMs) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (response.ok) return response.json();
    } catch {
      // not listening yet
    }
    await sleep(250);
  }
  throw new Error(
    `Edge did not expose /json/version on port ${port} within ${timeoutMs} ms. stderr:\n${edge.stderr() || '(empty)'}`,
  );
}

// ---------------------------------------------------------------------------
// native host preflight (SKIP only when the runtime is genuinely absent)
// ---------------------------------------------------------------------------

function registryDefault(key) {
  if (process.platform !== 'win32') return '';
  const result = spawnSync('reg.exe', ['query', key, '/ve'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return '';
  const line = String(result.stdout || '')
    .split(/\r?\n/u)
    .find((entry) => /REG_SZ/u.test(entry));
  const value = line?.match(/REG_SZ\s+(.+?)\s*$/u)?.[1];
  return value ? value.trim() : '';
}

/**
 * Returns `{ skip: reason }` when the native runtime is genuinely absent,
 * `{ fail: reason }` when the install is registered but internally inconsistent
 * (a real defect, not an absent runtime), or `{ ok: true, ... }`.
 */
function inspectNativeRuntime(extensionId) {
  const origin = `chrome-extension://${extensionId}/`;
  if (process.platform !== 'win32') {
    return { skip: 'registry lookup requires Windows' };
  }
  const key = `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`;
  const manifestPath = registryDefault(key);
  if (!manifestPath) {
    return { skip: `registry key ${key} not found (run host\\install.ps1)` };
  }
  if (!existsSync(manifestPath)) {
    return { skip: `native host manifest registered but missing on disk: ${manifestPath}` };
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    return { fail: `native host manifest is unreadable: ${manifestPath}: ${error.message}` };
  }
  if (manifest.name !== HOST_NAME) {
    return { fail: `native host manifest name is ${JSON.stringify(manifest.name)}, expected ${HOST_NAME}` };
  }
  const launcher = String(manifest.path || '');
  if (!launcher || !existsSync(launcher)) {
    return { skip: `native host launcher is missing: ${launcher || '(empty path)'}` };
  }

  let launcherText;
  try {
    launcherText = readFileSync(launcher, 'utf8');
  } catch (error) {
    return { fail: `native host launcher is unreadable: ${launcher}: ${error.message}` };
  }
  const python = /set "READALOUD_PY=([^"]+)"/u.exec(launcherText)?.[1] || '';
  const model = /set "READALOUD_MODEL=([^"]+)"/u.exec(launcherText)?.[1] || '';
  const voices = /set "READALOUD_VOICES=([^"]+)"/u.exec(launcherText)?.[1] || '';
  if (!python) return { fail: `launcher.cmd has no READALOUD_PY: ${launcher}` };
  if (!model) return { fail: `launcher.cmd has no READALOUD_MODEL: ${launcher}` };
  if (!existsSync(python)) {
    return { skip: `VieNeu venv python is missing: ${python}` };
  }
  if (!existsSync(model)) {
    return { skip: `VieNeu model directory is missing: ${model}` };
  }
  if (voices && !existsSync(voices)) {
    return { skip: `voices.json is missing: ${voices}` };
  }
  const origins = Array.isArray(manifest.allowed_origins) ? manifest.allowed_origins : [];
  if (!origins.includes(origin)) {
    return {
      fail: `native host allowed_origins ${JSON.stringify(origins)} does not include ${origin}`,
    };
  }

  return { ok: true, manifestPath, launcher, python, model, voices, origin };
}

// ---------------------------------------------------------------------------
// minimal CDP client (browser target + flattened sessions)
// ---------------------------------------------------------------------------

class Cdp {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
  }

  static async connect(url, timeoutMs = 15_000) {
    const client = new Cdp(url);
    await client.open(timeoutMs);
    return client;
  }

  async open(timeoutMs) {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const timer = setTimeout(
        () => reject(new Error(`WebSocket connect timeout after ${timeoutMs} ms`)),
        timeoutMs,
      );
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error(`WebSocket error for ${this.url}`));
      });
      ws.addEventListener('message', (event) => this.onMessage(event.data));
      ws.addEventListener('close', () => {
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timer);
          pending.reject(new Error(`CDP socket closed while waiting for ${pending.method}`));
        }
        this.pending.clear();
      });
    });
  }

  onMessage(data) {
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (message.id) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
      else pending.resolve(message.result);
      return;
    }
    for (const listener of this.listeners) {
      try {
        listener(message);
      } catch {
        // a listener must never break the protocol
      }
    }
  }

  send(method, params = {}, sessionId, timeoutMs = 30_000) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no CDP response after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, method, timer });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }

  on(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // already closed
    }
  }
}

// ---------------------------------------------------------------------------
// Edge lifecycle
// ---------------------------------------------------------------------------

function launchEdge({ profile, port }) {
  const args = [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--no-pings',
    // Offscreen documents have no user activation: without this the engine can
    // fall back to the OS voice and the native path would never be exercised.
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--window-size=1280,900',
    `--disable-extensions-except=${ROOT}`,
    `--load-extension=${ROOT}`,
    'about:blank',
  ];
  // A manual demo should be audible; an automated run must stay silent.
  if (HEADED) args.unshift('--disable-gpu');
  else args.unshift('--headless=new', '--disable-gpu', '--mute-audio');

  const child = spawn(EDGE, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-8_000);
  });
  child.on('error', (error) => {
    stderr += `\nspawn error: ${error.message}`;
  });

  return { child, args, stderr: () => stderr };
}

/** Always kill the whole Edge tree, even if the browser already exited. */
function killTree(pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve();
    if (process.platform !== 'win32') {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
      return resolve();
    }
    const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.on('exit', resolve);
    killer.on('error', resolve);
  });
}

// ---------------------------------------------------------------------------
// HTTP fixture (a plain http page: no privileged URL)
// ---------------------------------------------------------------------------

const PAGE_HTML = `<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><title>Read Aloud Lite E2E</title></head>
<body style="font:16px/1.6 system-ui;margin:40px">
  <h1>Bài kiểm tra E2E</h1>
  <p id="para">${PARAGRAPH}</p>
</body></html>`;

function startServer() {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(PAGE_HTML);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, port: server.address().port }),
    );
  });
}

// ---------------------------------------------------------------------------
// scenarios
// ---------------------------------------------------------------------------

const SELECT_PARAGRAPH = `(() => {
  const paragraph = document.getElementById('para');
  if (!paragraph) return null;
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  const selection = getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  const rect = paragraph.getBoundingClientRect();
  // content.js normalises the selection before sending it; host.log logs the
  // resulting length, so the check mirrors that normalisation here.
  const normalised = String(selection)
    .replace(/\\u00a0/g, ' ')
    .replace(/\\r\\n?/g, '\\n')
    .replace(/[ \\t]+/g, ' ')
    .replace(/ ?\\n[ \\t]*(?:\\n[ \\t]*)+/g, '\\n')
    .replace(/^[\\s]+|[\\s]+$/g, '');
  return {
    text: selection.toString(),
    chars: normalised.length,
    x: Math.min(rect.right - 2, rect.left + 40),
    y: rect.top + rect.height / 2,
  };
})()`;

const READ_BUTTON = `(() => {
  const button = document.getElementById('fb-reader-btn');
  if (!button) return null;
  const rect = button.getBoundingClientRect();
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
    text: button.textContent || '',
  };
})()`;

const TOAST = `document.getElementById('fb-reader-toast')?.textContent || ''`;
const STOP_BUTTON = `!!document.getElementById('fb-reader-stop')`;

async function runScenario({ extensionId }) {
  const EXT_PREFIX = `chrome-extension://${extensionId}/`;
  const profile = mkdtempSync(path.join(tmpdir(), 'ral-e2e-'));
  EVIDENCE.profile = profile;
  log(`profile      ${profile}`);
  const port = await freePort();
  const { server, port: httpPort } = await startServer();
  const edge = launchEdge({ profile, port });

  let browser = null;
  const sessions = new Map(); // sessionId -> url
  const attached = new Map(); // targetId -> Promise<sessionId>
  const seenErrors = new Set();
  // Isolated worlds are where content scripts run: the page's main world cannot
  // see `globalThis.__readAloudLite`, so injection is verified in there.
  const isolatedWorlds = new Map(); // sessionId -> Map<frameId, Set<contextId>>

  const noteError = (sessionId, source, text) => {
    const url = sessions.get(sessionId) || '';
    const entry = `${url} ${source}: ${quote(text)}`;
    if (seenErrors.has(entry)) return;
    seenErrors.add(entry);
    EVIDENCE.extensionErrors.push(entry);
    if (EVIDENCE.extensionErrors.length > 40) EVIDENCE.extensionErrors.shift();
  };

  const attachTarget = async (targetId, url) => {
    if (attached.has(targetId)) return attached.get(targetId);
    const promise = (async () => {
      let lastError;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          const { sessionId } = await browser.send('Target.attachToTarget', {
            targetId,
            flatten: true,
          });
          sessions.set(sessionId, url);
          await browser.send('Runtime.enable', {}, sessionId).catch(() => {});
          await browser.send('Log.enable', {}, sessionId).catch(() => {});
          await browser.send('Page.enable', {}, sessionId).catch(() => {});
          return sessionId;
        } catch (error) {
          lastError = error;
          await sleep(150);
        }
      }
      throw new Error(`could not attach to ${url}: ${lastError?.message || 'unknown error'}`);
    })();
    attached.set(targetId, promise);
    try {
      return await promise;
    } catch (error) {
      attached.delete(targetId);
      throw error;
    }
  };

  const onBrowserEvent = (message) => {
    const { method, params = {}, sessionId } = message;

    if (method === 'Target.targetCreated') {
      const info = params.targetInfo;
      if (info?.url?.startsWith(EXT_PREFIX)) {
        attachTarget(info.targetId, info.url).catch(() => {});
      }
      return;
    }
    if (method === 'Runtime.executionContextCreated') {
      const context = params.context;
      const frameId = context?.auxData?.frameId;
      if (frameId && context.auxData?.type === 'isolated') {
        const perFrame = isolatedWorlds.get(sessionId) || new Map();
        const ids = perFrame.get(frameId) || new Set();
        ids.add(context.id);
        perFrame.set(frameId, ids);
        isolatedWorlds.set(sessionId, perFrame);
      }
      return;
    }
    if (method === 'Runtime.exceptionThrown') {
      noteError(
        sessionId,
        'exception',
        params.exceptionDetails?.exception?.description ||
          params.exceptionDetails?.text ||
          'exception',
      );
      return;
    }
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
      noteError(
        sessionId,
        'console.error',
        (params.args || []).map((arg) => arg.value ?? arg.description ?? arg.type).join(' '),
      );
      return;
    }
    if (method === 'Log.entryAdded' && params.entry?.level === 'error') {
      noteError(sessionId, 'log', params.entry.text);
    }
  };

  const evaluate = async (sessionId, expression, timeoutMs = 30_000) => {
    const result = await browser.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true, userGesture: true },
      sessionId,
      timeoutMs,
    );
    if (result.exceptionDetails) {
      const detail =
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        JSON.stringify(result.exceptionDetails);
      throw new Error(`evaluate failed: ${detail}`);
    }
    return result.result?.value;
  };

  /**
   * Find the content script's isolated world for the main frame by probing
   * `__readAloudLite` (set by content.js). Returns `{ contextId, version }`.
   */
  const findContentWorld = async (sessionId) => {
    const { frameTree } = await browser.send('Page.getFrameTree', {}, sessionId);
    const frameId = frameTree.frame.id;
    const candidates = [...(isolatedWorlds.get(sessionId)?.get(frameId) || [])];
    for (const contextId of candidates) {
      const result = await browser
        .send(
          'Runtime.evaluate',
          {
            expression: 'globalThis.__readAloudLite?.version || ""',
            contextId,
            returnByValue: true,
          },
          sessionId,
          5_000,
        )
        .catch(() => null);
      const version = result?.result?.value;
      if (version) return { contextId, version };
    }
    throw new Error(
      `no isolated world exposes __readAloudLite (isolated contexts seen: ${
        isolatedWorlds.get(sessionId)?.get(frameId)?.size || 0
      })`,
    );
  };

  const poll = async (sessionId, expression, predicate, timeoutMs, label) => {
    const started = now();
    let last;
    let lastError;
    while (now() - started < timeoutMs) {
      try {
        last = await evaluate(sessionId, expression);
        lastError = undefined;
        if (predicate(last)) return { value: last, waited: now() - started };
      } catch (error) {
        lastError = error; // e.g. "execution context was destroyed" during a load
      }
      await sleep(200);
    }
    throw new Error(
      `${label} (waited ${timeoutMs} ms); last value ${JSON.stringify(last)}${
        lastError ? `; last error ${lastError.message}` : ''
      }`,
    );
  };

  const mouse = (sessionId, type, x, y) =>
    browser.send(
      'Input.dispatchMouseEvent',
      {
        type,
        x,
        y,
        button: 'left',
        buttons: type === 'mousePressed' ? 1 : 0,
        clickCount: 1,
        pointerType: 'mouse',
      },
      sessionId,
    );

  const createTarget = async (url) => {
    let lastError;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        const { targetId } = await browser.send('Target.createTarget', { url });
        await browser.send('Target.activateTarget', { targetId }).catch(() => {});
        const sessionId = await attachTarget(targetId, url);
        return { targetId, sessionId, url };
      } catch (error) {
        lastError = error;
        await sleep(250);
      }
    }
    throw new Error(`could not open ${url}: ${lastError?.message || 'unknown error'}`);
  };

  const findTarget = async (predicate, timeoutMs) => {
    const started = now();
    while (now() - started < timeoutMs) {
      const { targetInfos } = await browser.send('Target.getTargets');
      const found = targetInfos.find(predicate);
      if (found) return found;
      await sleep(250);
    }
    return null;
  };

  const targetList = async () =>
    (await browser.send('Target.getTargets')).targetInfos
      .map((info) => `${info.type} ${info.url}`)
      .join('\n');

  const revealReadButton = async (sessionId, selection) => {
    const started = now();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // A trusted release (no press, which would collapse the selection) fires
      // the content script's document-level mouseup handler.
      await mouse(sessionId, 'mouseReleased', selection.x, selection.y);
      const until = now() + (attempt === 0 ? 10_000 : 5_000);
      while (now() < until) {
        const info = await evaluate(sessionId, READ_BUTTON).catch(() => null);
        if (info) return info;
        await sleep(200);
      }
    }
    const diagnostics = await evaluate(
      sessionId,
      `({ toast: ${TOAST}, selected: String(getSelection()).slice(0, 60) })`,
    ).catch((error) => ({ error: error.message }));
    throw new Error(
      `#fb-reader-btn never appeared (${ms(now() - started)}); selected=${JSON.stringify(
        diagnostics.selected,
      )} toast=${JSON.stringify(diagnostics.toast)}`,
    );
  };

  /**
   * Wait for THIS read's synthesis. The request id is discovered from the
   * `speak request_id=... chars=<n> voice=<v>` line (chars + voice make it
   * unambiguous even when another process appends to the same host.log), then
   * its own `speak done request_id=<id> frames=<n>` must arrive.
   */
  const waitForSpeakDone = async (sessionId, offset, timeoutMs, { voice, chars }) => {
    const started = now();
    let requestId = '';
    let lastDelta = '';
    while (now() - started < timeoutMs) {
      const delta = readFrom(HOST_LOG, offset);
      lastDelta = delta;
      EVIDENCE.lastDelta = delta;
      EVIDENCE.hostDelta = delta;

      const toast = await evaluate(sessionId, TOAST).catch(() => '');
      if (toast) EVIDENCE.toastSamples.add(toast);

      if (!requestId) {
        for (const line of delta.split(/\r?\n/u)) {
          const match = /speak request_id=(\S+) chars=(\d+) voice=(.*?) speed=/u.exec(line);
          if (match && Number(match[2]) === chars && match[3] === voice) {
            requestId = match[1];
            break;
          }
        }
      }
      if (requestId) {
        const donePattern = new RegExp(`speak done request_id=${requestId.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?= )`, 'u');
        const doneLine = delta.split(/\r?\n/u).find((line) => donePattern.test(line));
        if (doneLine) return { doneLine, requestId };
        const failure = delta
          .split(/\r?\n/u)
          .find((line) => line.includes(`request_id=${requestId}`) && HOST_FAILURE.test(line));
        if (failure) throw new Error(`the host rejected request ${requestId}: ${failure}`);
      }
      await sleep(250);
    }
    throw new Error(
      `no "speak done" for this read within ${timeoutMs} ms (voice=${JSON.stringify(
        voice,
      )} chars=${chars}); host.log delta:\n${lastDelta.trim() || '(empty)'}\nhost.log tail:\n${logTail(8)}`,
    );
  };

  try {
    let version;
    await check(
      'Edge DevTools endpoint is up',
      async () => {
        version = await waitForVersion(port, edge);
        EVIDENCE.browser = version.Browser || '';
        return `${version.Browser} on port ${port}`;
      },
      { fatal: true },
    );

    browser = await Cdp.connect(version.webSocketDebuggerUrl);
    browser.on(onBrowserEvent);
    await browser.send('Target.setDiscoverTargets', { discover: true });
    for (const info of (await browser.send('Target.getTargets')).targetInfos) {
      if (info.url?.startsWith(EXT_PREFIX)) attachTarget(info.targetId, info.url).catch(() => {});
    }

    const isServiceWorker = (info) =>
      info.type === 'service_worker' &&
      info.url.startsWith(EXT_PREFIX) &&
      info.url.endsWith('/background.js');

    let popup = null;
    await check(
      `extension service worker loaded (${EXT_PREFIX}background.js)`,
      async () => {
        let sw = await findTarget(isServiceWorker, 12_000);
        if (!sw) {
          // Opening an extension page wakes a service worker that idled.
          popup = await createTarget(`${EXT_PREFIX}popup.html`);
          sw = await findTarget(isServiceWorker, 15_000);
        }
        if (!sw) throw new Error(`no extension service worker target; targets:\n${await targetList()}`);
        EVIDENCE.swUrl = sw.url;
        await attachTarget(sw.targetId, sw.url).catch(() => {});
        return sw.url;
      },
      { fatal: true },
    );

    await check(
      'popup page loads',
      async () => {
        popup = popup || (await createTarget(`${EXT_PREFIX}popup.html`));
        await poll(popup.sessionId, "document.readyState === 'complete'", Boolean, 20_000, 'popup load');
        return popup.url;
      },
      { fatal: true },
    );

    let page1;
    await check(
      'content script is injected into a normal http page',
      async () => {
        page1 = await createTarget(`http://127.0.0.1:${httpPort}/page1`);
        await poll(
          page1.sessionId,
          "document.readyState === 'complete' && !!document.getElementById('para')",
          Boolean,
          20_000,
          'page1 load',
        );
        const started = now();
        let world = null;
        while (!world && now() - started < 15_000) {
          world = await findContentWorld(page1.sessionId).catch(() => null);
          if (!world) await sleep(250);
        }
        if (!world) {
          throw new Error(
            `content.js did not run on ${page1.url}; page DOM title ${JSON.stringify(
              await evaluate(page1.sessionId, 'document.title').catch(() => ''),
            )}`,
          );
        }
        return `content.js ${world.version} in isolated world ${world.contextId} at ${page1.url}`;
      },
      { fatal: true },
    );

    let selection;
    await check(
      '"Đọc" button appears after a real selection + mouseup',
      async () => {
        selection = await evaluate(page1.sessionId, SELECT_PARAGRAPH);
        if (!selection?.text?.includes('Xin chào')) {
          throw new Error(`could not select the paragraph: ${JSON.stringify(selection)}`);
        }
        const started = now();
        const button = await revealReadButton(page1.sessionId, selection);
        TIMINGS.readButtonMs = now() - started;
        page1.button = button;
        return `selected ${selection.text.length} chars, button ${JSON.stringify(quote(button.text))} after ${ms(
          TIMINGS.readButtonMs,
        )}`;
      },
      { fatal: true },
    );

    await check(
      'native host connects through the extension (service worker port)',
      async () => {
        const found = await poll(
          popup.sessionId,
          `chrome.runtime.sendMessage({ target: 'background', type: 'tts/status' })`,
          (value) =>
            Boolean(value) &&
            (value.ok === false ||
              value.native?.available === false ||
              value.native?.modelLoaded === true),
          45_000,
          'native host status',
        );
        const status = found.value;
        if (status.ok === false) throw new Error(`tts/status failed: ${status.error || 'unknown error'}`);
        if (status.native?.available === false) {
          // `tts/status` does not expose the reason while no port exists, so ask
          // the browser to spawn the host from every context that could own the
          // port. background.js is the owner; an offscreen document cannot be,
          // because Chromium gives offscreen documents only the chrome.runtime
          // *messaging* subset (connectNative is undefined there). Comparing the
          // three contexts separates a broken install from a broken port wiring.
          const connectProbe = (tag) => `new Promise((resolve) => {
            const context = {
              from: ${JSON.stringify(tag)},
              kind: typeof ServiceWorkerGlobalScope === 'undefined' ? 'document' : 'service-worker',
              href: typeof location === 'undefined' ? '' : location.href,
              connectNative: typeof chrome.runtime?.connectNative,
              sendMessage: typeof chrome.runtime?.sendMessage,
              onMessage: typeof chrome.runtime?.onMessage?.addListener,
            };
            let done = false;
            let port;
            // Created before the try below: a failing connectNative must not
            // reach finish() while the timer is still in its dead zone.
            const timer = setTimeout(
              () => finish({ ok: false, error: 'no pong within 5 s (host process did not answer)' }),
              5_000,
            );
            const finish = (value) => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              try { port?.disconnect(); } catch {}
              resolve({ ...context, ...value });
            };
            try {
              port = chrome.runtime.connectNative(${JSON.stringify(HOST_NAME)});
            } catch (error) {
              finish({ ok: false, error: String(error?.message || error) });
              return;
            }
            port.onDisconnect.addListener(() =>
              finish({ ok: false, error: chrome.runtime.lastError?.message || 'disconnected' }),
            );
            port.onMessage.addListener(() => finish({ ok: true }));
            try { port.postMessage({ type: 'ping', request_id: 'e2e-probe' }); } catch (error) {
              finish({ ok: false, error: String(error?.message || error) });
            }
          })`;

          const probeIn = async (tag, sessionId) =>
            evaluate(sessionId, connectProbe(tag), 12_000).catch((error) => ({
              from: tag,
              ok: false,
              error: error.message,
            }));

          const popupProbe = await probeIn('popup', popup.sessionId);

          // background.js owns the native port; it keeps connectNative, unlike an
          // offscreen document.
          let swProbe = { from: 'service worker', kind: 'service-worker', ok: false, error: 'no background.js target' };
          const swTarget = await findTarget(isServiceWorker, 3_000);
          if (swTarget) {
            const sessionId = await attachTarget(swTarget.targetId, swTarget.url).catch(() => null);
            if (sessionId) swProbe = await probeIn('service worker', sessionId);
          }

          const offscreenTarget = (await browser.send('Target.getTargets')).targetInfos.find(
            (info) => info.url.startsWith(EXT_PREFIX) && info.url.endsWith('/offscreen.html'),
          );
          const offscreenProbe = offscreenTarget
            ? await (async () => {
                const sessionId = await attachTarget(offscreenTarget.targetId, offscreenTarget.url);
                return probeIn('offscreen', sessionId);
              })()
            : { from: 'offscreen', ok: false, error: 'no offscreen.html target exists' };

          const table = [popupProbe, swProbe, offscreenProbe]
            .map(
              (probe) =>
                `${probe.from} (${probe.kind || 'unknown'}): connectNative=${probe.connectNative} ` +
                `sendMessage=${probe.sendMessage} onMessage=${probe.onMessage} -> ` +
                `${probe.ok === true ? 'pong' : probe.error || 'failed'}`,
            )
            .join('\n  ');

          if (swProbe.ok === true) {
            throw new Error(
              `the service worker can open a native port (pong received), but tts/status reports ` +
                `native=${JSON.stringify(status.native)}: background.js lost its port or reports stale state` +
                `\n  probes:\n  ${table}`,
            );
          }
          if (popupProbe.ok === true) {
            throw new Error(
              `background.js cannot reach the native host while popup.html can (pong received): the ` +
                `service-worker port wiring is broken, not the install` +
                `\n  probes:\n  ${table}`,
            );
          }
          throw new Error(
            `the native host could not be reached from any extension context (tts/status native=` +
              `${JSON.stringify(status.native)}); the registry/launcher preflight passed, so this is a real ` +
              `host-start failure\n  probes:\n  ${table}`,
          );
        }
        if (status.native?.modelLoaded !== true) {
          throw new Error('the native host connected but the VieNeu model never finished loading');
        }
        return `available=true state=${status.native.state} voices=${status.native.voices} modelLoaded=true (${ms(
          found.waited,
        )})`;
      },
      { fatal: true },
    );    await check(
      'clicking "Đọc" starts a read (stop button appears)',
      async () => {
        TIMINGS.clickAt = now();
        EVIDENCE.logBefore = fileSize(HOST_LOG);
        await mouse(page1.sessionId, 'mousePressed', page1.button.x, page1.button.y);
        await mouse(page1.sessionId, 'mouseReleased', page1.button.x, page1.button.y);
        const stop = await poll(page1.sessionId, STOP_BUTTON, Boolean, 15_000, 'stop button');
        TIMINGS.stopButtonMs = stop.waited;
        return `${ms(stop.waited)} after the click`;
      },
      { fatal: true },
    );

    await check(
      'native host synthesised audio (speak done, frames >= 1)',
      async () => {
        const { doneLine } = await waitForSpeakDone(page1.sessionId, EVIDENCE.logBefore, 90_000, {
          voice: DEFAULT_VOICE,
          chars: selection.chars,
        });
        TIMINGS.speakDoneMs = now() - TIMINGS.clickAt;
        EVIDENCE.speakLine = doneLine;
        const frames = Number(/frames=(\d+)/u.exec(doneLine)?.[1] || 0);
        if (frames < 1) throw new Error(`frames=${frames} in ${doneLine}`);
        return `${ms(TIMINGS.speakDoneMs)} after the click - ${quote(doneLine)}`;
      },
      { fatal: true },
    );

    await check(
      'UI returns to idle after playback ends',
      async () => {
        await poll(page1.sessionId, STOP_BUTTON, (shown) => !shown, 60_000, 'idle after playback');
        TIMINGS.playbackEndedMs = now() - TIMINGS.clickAt;
        return `${ms(TIMINGS.playbackEndedMs)} after the click`;
      },
      { fatal: true },
    );

    await check('no error toast is shown', async () => {
      const finalToast = await evaluate(page1.sessionId, TOAST);
      if (finalToast) EVIDENCE.toastSamples.add(finalToast);
      const offenders = [...EVIDENCE.toastSamples].filter((text) => ERROR_TOAST.test(text));
      if (offenders.length) throw new Error(offenders.map(quote).join(' | '));
      return EVIDENCE.toastSamples.size
        ? `only informational toasts: ${[...EVIDENCE.toastSamples].map(quote).join(' | ')}`
        : 'no toast at all';
    });

    let voices = [];
    await check(
      `popup lists all ${VOICE_COUNT} VieNeu voices`,
      async () => {
        const found = await poll(
          popup.sessionId,
          `[...document.querySelectorAll('#voiceSelect option')].map((option) => option.value)`,
          (list) => Array.isArray(list) && list.length === VOICE_COUNT,
          30_000,
          'popup voice list',
        );
        voices = found.value;
        return `count=${voices.length}`;
      },
      { fatal: true },
    );

    await check(`default voice is "${DEFAULT_VOICE}"`, async () => {
      const value = await evaluate(popup.sessionId, `document.getElementById('voiceSelect').value`);
      if (value !== DEFAULT_VOICE) throw new Error(`selected ${JSON.stringify(value)}`);
      return DEFAULT_VOICE;
    });

    await check('popup reports the native VieNeu engine', async () => {
      const found = await poll(
        popup.sessionId,
        `({
          status: document.getElementById('engineStatus')?.textContent || '',
          host: document.getElementById('hostInfo')?.textContent || '',
        })`,
        (value) => /VieNeu/u.test(value?.status || '') && !/dự phòng/u.test(value?.status || ''),
        30_000,
        'native engine indicator',
      );
      if (!/VieNeu/u.test(found.value.status)) {
        throw new Error(`engine status ${quote(found.value.status)}`);
      }
      return `${quote(found.value.status)} | ${quote(found.value.host)}`;
    });

    const otherVoice =
      voices.find((voice) => voice === 'Trúc Ly') || voices.find((voice) => voice !== DEFAULT_VOICE) || '';

    await check(
      'voice selection persists to chrome.storage.sync',
      async () => {
        if (!otherVoice) throw new Error('no alternative voice in the popup list');
        await evaluate(
          popup.sessionId,
          `(() => {
            const select = document.getElementById('voiceSelect');
            select.value = ${JSON.stringify(otherVoice)};
            select.dispatchEvent(new Event('change', { bubbles: true }));
            return select.value;
          })()`,
        );
        const stored = await poll(
          popup.sessionId,
          `chrome.storage.sync.get({ voiceId: '' }).then((value) => value.voiceId)`,
          (value) => value === otherVoice,
          10_000,
          'chrome.storage.sync voiceId',
        );
        return `${JSON.stringify(stored.value)}`;
      },
      { fatal: true },
    );

    let page2 = null;
    await check(
      `next read uses the selected voice (${JSON.stringify(otherVoice)})`,
      async () => {
        page2 = await createTarget(`http://127.0.0.1:${httpPort}/page2`);
        await poll(
          page2.sessionId,
          "document.readyState === 'complete' && !!document.getElementById('para')",
          Boolean,
          20_000,
          'page2 load',
        );
        const injectedAt = now();
        let page2World = null;
        while (!page2World && now() - injectedAt < 15_000) {
          page2World = await findContentWorld(page2.sessionId).catch(() => null);
          if (!page2World) await sleep(250);
        }
        if (!page2World) throw new Error('content.js did not run on the second fresh tab');
        const selection2 = await evaluate(page2.sessionId, SELECT_PARAGRAPH);
        if (!selection2?.text) throw new Error('could not select the paragraph on page2');
        const button2 = await revealReadButton(page2.sessionId, selection2);
        const logBefore2 = fileSize(HOST_LOG);
        await mouse(page2.sessionId, 'mousePressed', button2.x, button2.y);
        await mouse(page2.sessionId, 'mouseReleased', button2.x, button2.y);
        await poll(page2.sessionId, STOP_BUTTON, Boolean, 15_000, 'second stop button');
        const { doneLine } = await waitForSpeakDone(page2.sessionId, logBefore2, 90_000, {
          voice: otherVoice,
          chars: selection2.chars,
        });
        EVIDENCE.secondSpeakLine = doneLine;
        const frames = Number(/frames=(\d+)/u.exec(doneLine)?.[1] || 0);
        if (frames < 1) throw new Error(`frames=${frames} in ${quote(doneLine)}`);
        return `voice=${JSON.stringify(otherVoice)} - ${quote(doneLine)}`;
      },
      { fatal: true },
    );

    await check('the second read also returns to idle', async () => {
      const started = now();
      const idle = await poll(
        page2.sessionId,
        STOP_BUTTON,
        (shown) => !shown,
        60_000,
        'idle after the second read',
      );
      return `${ms(now() - started)} after the click`;
    });

    await check('no error toast after both reads', async () => {
      const finalToast = await evaluate(page1.sessionId, TOAST);
      if (finalToast) EVIDENCE.toastSamples.add(finalToast);
      const offenders = [...EVIDENCE.toastSamples].filter((text) => ERROR_TOAST.test(text));
      if (offenders.length) throw new Error(offenders.map(quote).join(' | '));
      return 'none';
    });

    return true;
  } catch (error) {
    EVIDENCE.hostTail = logTail();
    if (!(error instanceof FatalCheck)) {
      failures += 1;
      process.stdout.write(`FAIL  E2E run threw unexpectedly - ${error.message}\n`);
      if (error.stack) process.stdout.write(`${error.stack}\n`);
    }
    throw error;
  } finally {
    browser?.close();
    await new Promise((resolve) => server.close(resolve));
    await killTree(edge.child.pid);
    // Belt and braces: taskkill can race the exit, so give Windows a moment
    // before deleting the profile directory.
    await sleep(600);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
        break;
      } catch {
        await sleep(400);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

function printEvidence() {
  if (EVIDENCE.profile) {
    process.stdout.write(`  profile: ${EVIDENCE.profile} (temp, removed)\n`);
  }
  if (EVIDENCE.hostDelta.trim()) {
    process.stdout.write('  host.log delta (last read):\n');
    for (const line of EVIDENCE.lastDelta.trim().split(/\r?\n/u).slice(-12)) {
      process.stdout.write(`    ${line}\n`);
    }
  }
  if (EVIDENCE.extensionErrors.length) {
    process.stdout.write('  extension console errors:\n');
    for (const entry of EVIDENCE.extensionErrors.slice(-12)) process.stdout.write(`    ${entry}\n`);
  }
  if (EVIDENCE.toastSamples.size) {
    process.stdout.write(
      `  toasts seen: ${[...EVIDENCE.toastSamples].map(quote).join(' | ')}\n`,
    );
  }
  process.stdout.write(`  host.log tail:\n${logTail(10)}\n`);
}

function printSummary() {
  process.stdout.write('\n');
  process.stdout.write(`  mode:           ${EVIDENCE.mode}\n`);
  process.stdout.write(`  browser:        ${EVIDENCE.browser}\n`);
  process.stdout.write(`  extension id:   ${EVIDENCE.extensionId}\n`);
  if (EVIDENCE.swUrl) process.stdout.write(`  service worker: ${EVIDENCE.swUrl}\n`);
  if (TIMINGS.readButtonMs !== undefined)
    process.stdout.write(`  read button:    ${ms(TIMINGS.readButtonMs)} after selection\n`);
  if (TIMINGS.stopButtonMs !== undefined)
    process.stdout.write(`  stop button:    ${ms(TIMINGS.stopButtonMs)} after click\n`);
  if (TIMINGS.speakDoneMs !== undefined)
    process.stdout.write(`  speak done:     ${ms(TIMINGS.speakDoneMs)} after click\n`);
  if (TIMINGS.playbackEndedMs !== undefined)
    process.stdout.write(`  playback ended: ${ms(TIMINGS.playbackEndedMs)} after click\n`);
  if (EVIDENCE.speakLine) process.stdout.write(`  host speak:     ${EVIDENCE.speakLine}\n`);
  if (EVIDENCE.secondSpeakLine) process.stdout.write(`  second speak:   ${EVIDENCE.secondSpeakLine}\n`);
}

async function main() {
  if (typeof WebSocket !== 'function') {
    process.stdout.write('FAIL  Node 22+ is required (global WebSocket is missing)\nE2E FAIL (1)\n');
    return 1;
  }
  if (!existsSync(path.join(ROOT, 'manifest.json'))) {
    process.stdout.write(`FAIL  extension manifest not found at ${path.join(ROOT, 'manifest.json')}\nE2E FAIL (1)\n`);
    return 1;
  }
  if (!existsSync(EDGE)) {
    process.stdout.write(`SKIP: Edge not found at ${EDGE} (set EDGE_BIN to override)\n`);
    return 0;
  }

  let extensionId;
  try {
    extensionId = deriveExtensionId();
  } catch (error) {
    process.stdout.write(`FAIL  cannot derive the extension id - ${error.message}\nE2E FAIL (1)\n`);
    return 1;
  }
  EVIDENCE.extensionId = extensionId;
  const EXT_PREFIX = `chrome-extension://${extensionId}/`;

  const runtime = inspectNativeRuntime(extensionId);
  if (runtime.skip) {
    process.stdout.write(`SKIP: native host runtime absent - ${runtime.skip}\n`);
    return 0;
  }
  if (runtime.fail) {
    process.stdout.write(`FAIL  native host install is inconsistent - ${runtime.fail}\nE2E FAIL (1)\n`);
    return 1;
  }

  log(`repo         ${ROOT}`);
  log(`edge         ${EDGE}`);
  log(`mode         ${EVIDENCE.mode}`);
  log(`extension id ${extensionId}`);
  log(`native host  ${runtime.launcher}`);
  log(`venv         ${runtime.python}`);
  log(`model        ${runtime.model}`);
  log(`host log     ${HOST_LOG}`);
  log(`origin       ${EXT_PREFIX}`);

  try {
    await runScenario({ extensionId });
  } catch {
    // Every failing check already printed its own FAIL line.
  }

  if (failures === 0) {
    printSummary();
    process.stdout.write('\nE2E PASS\n');
    return 0;
  }

  process.stdout.write('\n');
  printEvidence();
  process.stdout.write(`\nE2E FAIL (${failures})\n`);
  return 1;
}

const code = await main();
process.exitCode = code;
