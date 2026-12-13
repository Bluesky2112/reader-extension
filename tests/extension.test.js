// Static integrity checks for the unpacked Chrome MV3 extension.
//
// No browser and no network: every assertion reads files from disk relative to
// the repository root (anchored with import.meta.url, never process.cwd()).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

import { DEFAULTS, PIPER_VOICES, HF_MIRRORS, MSG, TARGET, INIT_TOTAL_MS, SPEAK_WATCHDOG_MS } from '../lib/constants.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');
const read = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');
const readJson = (...parts) => JSON.parse(read(...parts));

const IGNORE_DIRS = new Set(['node_modules', '.git', '.scratch', '.worktrees']);

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files;
}

const isVendor = (file) => /(^|[\\/])vendor[\\/]/u.test(path.relative(ROOT, file));
const isJs = (file) => /\.(?:js|mjs|cjs)$/iu.test(file);
const isHtml = (file) => /\.html?$/iu.test(file);

// ---------------------------------------------------------------------------
// manifest
// ---------------------------------------------------------------------------

test('manifest.json: valid MV3 manifest with existing entry files', () => {
  const manifest = readJson('manifest.json');

  assert.equal(manifest.manifest_version, 3, 'manifest_version must be 3');
  assert.ok(manifest.background && typeof manifest.background.service_worker === 'string');
  assert.ok(existsSync(path.join(ROOT, manifest.background.service_worker)), 'service worker missing');

  // content scripts
  assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length > 0);
  for (const entry of manifest.content_scripts) {
    for (const file of [...(entry.js || []), ...(entry.css || [])]) {
      assert.ok(existsSync(path.join(ROOT, file)), `content script asset missing: ${file}`);
    }
  }

  // popup
  assert.ok(manifest.action && typeof manifest.action.default_popup === 'string');
  assert.ok(existsSync(path.join(ROOT, manifest.action.default_popup)), 'default_popup missing');

  // icons (optional but must exist when declared)
  for (const [size, iconPath] of Object.entries(manifest.icons || {})) {
    assert.ok(existsSync(path.join(ROOT, iconPath)), `icon ${size} missing: ${iconPath}`);
  }

  // cross-origin isolation is required for the threaded WASM runtime.
  assert.equal(manifest.cross_origin_embedder_policy?.value, 'require-corp');
  assert.equal(manifest.cross_origin_opener_policy?.value, 'same-origin');
});

test('manifest CSP allows wasm-unsafe-eval and only self scripts', () => {
  const csp = readJson('manifest.json').content_security_policy?.extension_pages || '';
  assert.match(csp, /wasm-unsafe-eval/u, 'CSP must allow wasm-unsafe-eval');
  assert.match(csp, /script-src\s+'self'/u, 'CSP script-src must be self');
});

test('manifest permissions are exactly storage + offscreen (no activeTab)', () => {
  const { permissions } = readJson('manifest.json');
  assert.ok(Array.isArray(permissions), 'permissions must be an array');
  assert.deepEqual(
    [...permissions].sort(),
    ['offscreen', 'storage'],
    'permissions must be exactly [storage, offscreen]',
  );
  assert.ok(!permissions.includes('activeTab'), 'activeTab was removed and must not come back');
});

// ---------------------------------------------------------------------------
// offscreen document wiring
// ---------------------------------------------------------------------------

test('offscreen.html exists and is referenced by background.js', () => {
  assert.ok(existsSync(path.join(ROOT, 'offscreen.html')), 'offscreen.html missing');
  const background = read('background.js');
  assert.match(background, /offscreen\.html/u, 'background.js must reference offscreen.html');
});

test('MV3 offscreen document never touches chrome.storage; background supplies settings', () => {
  // Regression guard: in an offscreen document only chrome.runtime exists.
  // chrome.storage is undefined, so reading it there throws at runtime. The
  // service worker must read settings and forward them with each message.
  //
  // Comments are stripped first: the source is allowed to *document* the
  // restriction, just not to execute `chrome.storage`.
  const stripJsComments = (source) =>
    source
      .replace(/\/\*[\s\S]*?\*\//gu, ' ')
      .replace(/(^|[^:])\/\/[^\n\r]*/gu, '$1');

  const offscreen = stripJsComments(read('offscreen.js'));
  const background = read('background.js');

  assert.doesNotMatch(
    offscreen,
    /chrome\.storage/u,
    'offscreen.js must not reference chrome.storage (undefined in offscreen documents)',
  );
  assert.match(
    background,
    /chrome\.storage\.sync\.get/u,
    'background.js must read settings from chrome.storage.sync before forwarding',
  );
  assert.match(
    background,
    /\bsettings\b/u,
    'background.js must forward the resolved settings to the offscreen document',
  );
});

// ---------------------------------------------------------------------------
// worker / content-script wiring
// ---------------------------------------------------------------------------

test('background.js forwards settings for the right messages and retries safely', () => {
  const source = read('background.js');

  const setLiteral = source.match(/NEEDS_SETTINGS\s*=\s*new\s+Set\(\s*\[([^\]]*)\]/u);
  assert.ok(setLiteral, 'background.js must declare NEEDS_SETTINGS as a Set literal');
  const body = setLiteral[1];
  for (const key of ['SPEAK', 'WARM', 'MODEL_DOWNLOAD', 'MODEL_REMOVE']) {
    assert.ok(
      new RegExp(`\\b${key}\\b`, 'u').test(body) || body.includes(MSG[key]),
      `NEEDS_SETTINGS must include MSG.${key} (${MSG[key]})`,
    );
  }

  // The retry regex only covers connection-establishment races; retrying a
  // closed message port would repeat work that already completed. Strip line
  // comments first: the source documents the excluded string in a comment.
  const codeLines = source.split(/\r?\n/u).filter((line) => !line.trimStart().startsWith('//'));
  const retryRegexLine = codeLines.find((line) =>
    /\/[^/\n]*Receiving end does not exist[^/\n]*\/[a-z]*/u.test(line),
  );
  assert.ok(retryRegexLine, 'background.js must retry on a "Receiving end does not exist" regex literal');
  assert.doesNotMatch(retryRegexLine, /message port closed/iu, 'retry regex must not include "message port closed"');
  // The same condition may also cover the generic connection race.
  assert.match(retryRegexLine, /Receiving end does not exist/u);
});

test('content.js literals match TARGET/MSG from lib/constants.js', () => {
  // Content scripts cannot import ES modules, so content.js repeats the
  // message/target strings. This guards those literals against drift.
  const source = read('content.js');
  const quote = '[\'"`]';
  const quoted = (value) => new RegExp(quote + value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + quote, 'u');

  for (const [name, value] of [
    ['TARGET.BACKGROUND', TARGET.BACKGROUND],
    ['TARGET.UI', TARGET.UI],
    ['MSG.SPEAK', MSG.SPEAK],
    ['MSG.STOP', MSG.STOP],
  ]) {
    assert.match(source, quoted(value), `content.js must use the literal '${value}' (${name})`);
  }
});

test('offscreen.js handles worker crashes and a stalled initialisation', () => {
  const source = read('offscreen.js');
  assert.match(source, /synthWorker\.addEventListener\(\s*['"]error['"]/u, "missing synthWorker 'error' listener");
  assert.match(source, /synthWorker\.addEventListener\(\s*['"]messageerror['"]/u, "missing synthWorker 'messageerror' listener");
  assert.match(source, /\bINIT_TOTAL_MS\b/u, 'offscreen.js must bound initialisation with INIT_TOTAL_MS');
  assert.equal(typeof INIT_TOTAL_MS, 'number', 'INIT_TOTAL_MS must be exported by lib/constants.js');
  assert.ok(INIT_TOTAL_MS > 0, 'INIT_TOTAL_MS must be positive');
});

// ---------------------------------------------------------------------------
// HTML script references
// ---------------------------------------------------------------------------

test('HTML script tags are local, existing files (no remote scripts)', () => {
  const scriptRe = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/giu;
  const htmlFiles = walk(ROOT).filter(isHtml);

  for (const file of htmlFiles) {
    const html = readFileSync(file, 'utf8');
    for (const match of html.matchAll(scriptRe)) {
      const src = match[1];
      assert.ok(
        !/^(?:https?:)?\/\//iu.test(src),
        `${rel(file)}: refuses remote script "${src}"`,
      );
      const target = path.resolve(path.dirname(file), src);
      assert.ok(existsSync(target), `${rel(file)}: script "${src}" does not exist`);
    }
  }

  // The two modules that must be present.
  assert.match(read('popup.html'), /src\s*=\s*["']popup\.js["']/iu);
  assert.match(read('offscreen.html'), /src\s*=\s*["']offscreen\.js["']/iu);
});

// ---------------------------------------------------------------------------
// relative imports
// ---------------------------------------------------------------------------

test('every relative import / new URL() resolves to an existing file', () => {
  const files = walk(ROOT).filter((file) => isJs(file) && !isVendor(file));

  const resolveSpecifier = (file, spec) => {
    const clean = spec.split(/[?#]/u)[0];
    const target = path.resolve(path.dirname(file), clean);
    if (clean.endsWith('/')) {
      assert.ok(
        existsSync(target) && statSync(target).isDirectory(),
        `${rel(file)}: cannot resolve directory "${spec}"`,
      );
    } else {
      assert.ok(existsSync(target), `${rel(file)}: cannot resolve "${spec}" -> ${rel(target)}`);
    }
  };

  const fromRe = /\bfrom\s*['"](\.[^'"]+)['"]/gu;
  const sideEffectRe = /\bimport\s*['"](\.[^'"]+)['"]/gu;
  const urlRe = /new\s+URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/gu;

  let checked = 0;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(fromRe)) {
      resolveSpecifier(file, match[1]);
      checked += 1;
    }
    for (const match of text.matchAll(sideEffectRe)) {
      resolveSpecifier(file, match[1]);
      checked += 1;
    }
    for (const match of text.matchAll(urlRe)) {
      resolveSpecifier(file, match[1]);
      checked += 1;
    }
  }
  assert.ok(checked > 0, 'expected to find relative imports to verify');
});

// ---------------------------------------------------------------------------
// vendored runtime assets
// ---------------------------------------------------------------------------

test('vendor runtime files referenced by engine.js and THIRD_PARTY.md exist', () => {
  const explicit = [
    'vendor/ort/ort.wasm.min.mjs',
    'vendor/piper/piper_phonemize.js',
    'vendor/piper/piper_phonemize.wasm',
    'vendor/piper/piper_phonemize.data',
  ];
  for (const file of explicit) {
    assert.ok(existsSync(path.join(ROOT, file)), `required vendor file missing: ${file}`);
    assert.ok(read('lib/piper/engine.js').includes(path.basename(file)) || file.startsWith('vendor/ort/'), `${file} not referenced`);
  }

  const third = read('vendor/THIRD_PARTY.md');
  const declared = [...third.matchAll(/`(vendor\/[^`]+)`/gu)].map((match) => match[1]);
  assert.ok(declared.length >= 4, 'THIRD_PARTY.md should declare the bundled files');
  for (const file of declared) {
    assert.ok(existsSync(path.join(ROOT, file)), `THIRD_PARTY.md declares missing file: ${file}`);
  }
});

test('vendor licences and the GPL-3.0 source offer are present', () => {
  for (const file of ['vendor/ort/LICENSE', 'vendor/piper/LICENSE.espeak-ng']) {
    assert.ok(existsSync(path.join(ROOT, file)), `missing bundled licence: ${file}`);
  }
  const third = read('vendor/THIRD_PARTY.md');
  assert.match(third, /GPL-3\.0/u, 'THIRD_PARTY.md must mention GPL-3.0');
  assert.match(third, /corresponding source|source offer/iu, 'THIRD_PARTY.md must include a source offer');
});

// ---------------------------------------------------------------------------
// package.json
// ---------------------------------------------------------------------------

test('package.json: ESM project with a node --test script', () => {
  const pkg = readJson('package.json');
  assert.equal(pkg.type, 'module', 'package must be type=module');
  assert.equal(typeof pkg.scripts?.test, 'string', 'package must define scripts.test');
  assert.match(pkg.scripts.test, /node\s+--test/u, 'test script must use node --test');
  assert.match(pkg.scripts.test, /tests\//u, 'test script must target tests/');
});

// ---------------------------------------------------------------------------
// constants integrity (extension-facing)
// ---------------------------------------------------------------------------

test('constants: default voice and model metadata are internally consistent', () => {
  assert.ok(DEFAULTS.voiceId in PIPER_VOICES, 'DEFAULTS.voiceId must be a known voice');

  for (const [id, voice] of Object.entries(PIPER_VOICES)) {
    assert.ok(voice.path.endsWith('.onnx'), `${id}: model path must end with .onnx`);
  }
  assert.ok(PIPER_VOICES[DEFAULTS.voiceId].bytes > 0, 'default voice needs a positive byte size');

  for (const mirror of HF_MIRRORS) {
    assert.match(mirror, /^https:\/\//u, `mirror must be https: ${mirror}`);
    assert.match(mirror, /piper-voices\/resolve\/[^/]+$/u, `mirror must end with a piper-voices resolve path: ${mirror}`);
  }
});

// ---------------------------------------------------------------------------
// engine model/config URLs (regression: .onnx.onnx)
// ---------------------------------------------------------------------------

test('engine builds model/config URLs without duplicating .onnx', async () => {
  // Regression guard for the bug where engine.js called
  // `_ensureFile('.onnx.json')` / `_ensureFile('.onnx')` even though
  // cache.fileName already appends `.onnx` and voice.path already ends in
  // `.onnx`, producing `...medium.onnx.onnx` / `...medium.onnx.onnx.json` (404).
  //
  // Prefer behaviour: when the coder exports a pure `voiceUrls(voice)` helper,
  // exercise it directly. Importing engine.js is best-effort only because it
  // pulls in the ORT/piper vendor modules at top level; if that import cannot
  // be evaluated in Node we fall back to the (safer) static source checks.
  const engineSource = read('lib/piper/engine.js');
  const exportsHelper = /export\s+(?:async\s+)?(?:function\s+voiceUrls|const\s+voiceUrls|\{[^}]*\bvoiceUrls\b)/u.test(
    engineSource,
  );

  if (exportsHelper) {
    let helper = null;
    try {
      const mod = await import(pathToFileURL(path.join(ROOT, 'lib', 'piper', 'engine.js')).href);
      if (typeof mod?.voiceUrls === 'function') helper = mod.voiceUrls;
    } catch {
      helper = null; // vendor modules are browser-only; fall through to static checks
    }

    if (helper) {
      for (const [id, voice] of Object.entries(PIPER_VOICES)) {
        const urls = helper(voice) || {};
        const model = String(urls.model ?? urls.modelUrl ?? urls[0] ?? '');
        const config = String(urls.config ?? urls.configUrl ?? urls[1] ?? '');

        assert.match(model, /^https:\/\//u, `${id}: model URL must be https (got ${model})`);
        assert.match(config, /^https:\/\//u, `${id}: config URL must be https (got ${config})`);
        assert.ok(model.endsWith(voice.path), `${id}: model URL must end with voice.path (got ${model})`);
        assert.ok(
          config.endsWith(`${voice.path}.json`),
          `${id}: config URL must end with \${voice.path}.json (got ${config})`,
        );
        assert.ok(!model.includes('.onnx.onnx'), `${id}: model URL duplicates .onnx (got ${model})`);
        assert.ok(!config.includes('.onnx.onnx'), `${id}: config URL duplicates .onnx (got ${config})`);
      }
      return; // behaviour branch verified
    }
  }

  // Static fallback: cache.fileName appends `.onnx`, so the engine must pass ''
  // for the model and '.json' for the config.
  assert.doesNotMatch(engineSource, /\.onnx\.onnx/u, 'engine.js must not build .onnx.onnx URLs');
  assert.match(
    engineSource,
    /_ensureFile\(\s*['"]\.json['"]/u,
    "config must be fetched with _ensureFile('.json') (fileName already adds .onnx)",
  );
  assert.match(
    engineSource,
    /_ensureFile\(\s*['"]['"]/u,
    "model must be fetched with _ensureFile('') (fileName already adds .onnx / voice.path ends in .onnx)",
  );

  // cache.fileName keeps owning the `.onnx` suffix.
  assert.match(
    read('lib/piper/cache.js'),
    /`\$\{voiceId\}\.onnx\$\{ext\}`/u,
    'cache.fileName must still append .onnx to the voice id',
  );
});

// ---------------------------------------------------------------------------
// docs must not advertise a voice that is not shipped
// ---------------------------------------------------------------------------

test('README/docs only advertise shipped voices (excluded ones must be marked)', () => {
  // An unshipped voice is tolerated when it is clearly presented as excluded.
  // Keep this lenient so ordinary wording changes in the docs do not fail a
  // static gate; a positively-advertised unknown voice still fails.
  const EXCLUDE = /(không|loại|bỏ|excluded|not\s+(?:included|shipped|used|supported))/iu;
  const idRe = /vi_VN-[A-Za-z0-9_.-]+/gu;

  for (const file of ['README.md', 'docs/why-piper.html']) {
    const text = read(file);
    const lines = text.split(/\r?\n/u);
    const ids = new Set([...text.matchAll(idRe)].map((match) => match[0]));

    for (const id of ids) {
      if (id in PIPER_VOICES) continue;
      const lineIndexes = lines
        .map((line, index) => (line.includes(id) ? index : -1))
        .filter((index) => index >= 0);
      const markedExcluded = lineIndexes.some(
        (index) => EXCLUDE.test(lines[index]) || EXCLUDE.test(lines[index + 1] || ''),
      );
      assert.ok(
        markedExcluded,
        `${file}: "${id}" is advertised but not in PIPER_VOICES and is not marked as excluded`,
      );
    }
  }

  // The recommended default voice must actually be documented in the README.
  assert.ok(read('README.md').includes(DEFAULTS.voiceId), `README.md must mention ${DEFAULTS.voiceId}`);
});

// ---------------------------------------------------------------------------
// final hardening regressions
// ---------------------------------------------------------------------------

test('watchdog: constants stay in sync and the callback cancels playback', () => {
  assert.equal(SPEAK_WATCHDOG_MS, 35_000, 'SPEAK_WATCHDOG_MS must be 35_000');
  assert.equal(INIT_TOTAL_MS, 180_000, 'INIT_TOTAL_MS must be 180_000');

  const source = read('content.js');
  const literal = source.match(/\bSPEAK_WATCHDOG_MS\s*=\s*([0-9][0-9_]*)\s*;/u);
  assert.ok(literal, 'content.js must define a SPEAK_WATCHDOG_MS literal');
  assert.equal(
    Number(literal[1].replace(/_/gu, '')),
    SPEAK_WATCHDOG_MS,
    'content.js watchdog literal must equal the exported constant',
  );

  const block = source.match(/setTimeout\(\s*\(\)\s*=>\s*\{([\s\S]*?)\}\s*,\s*SPEAK_WATCHDOG_MS\s*\)/u);
  assert.ok(block, 'content.js must arm the watchdog with setTimeout(..., SPEAK_WATCHDOG_MS)');
  assert.match(
    block[1],
    /\bstopReading\s*\(/u,
    'watchdog must call stopReading() to cancel the stale request, not only hide the UI',
  );
});

test('offscreen.js respawns the synth worker after a crash', () => {
  const source = read('offscreen.js');
  const spawnAt = source.indexOf('function spawnSynthWorker');
  assert.ok(spawnAt >= 0, 'offscreen.js must define spawnSynthWorker()');
  const spawn = source.slice(spawnAt, spawnAt + 900);
  assert.match(spawn, /synthWorker\.terminate\s*\(/u, 'spawnSynthWorker must terminate the old worker');
  assert.match(spawn, /new\s+Worker\s*\(/u, 'spawnSynthWorker must create a new Worker');

  assert.match(source, /^spawnSynthWorker\s*\(\s*\)\s*;/mu, 'spawnSynthWorker() must run at module init');

  const failAt = source.indexOf('function failEngine');
  assert.ok(failAt >= 0, 'offscreen.js must define failEngine()');
  const fail = source.slice(failAt, failAt + 1200);
  assert.match(fail, /spawnSynthWorker\s*\(\s*\)/u, 'failEngine must respawn the worker');
});

test("worker 'reset' drains the queue and init is generation-guarded", () => {
  const source = read('lib/piper/worker.js');

  const initAt = source.indexOf("case 'init'");
  const synthAt = source.indexOf("case 'synth'");
  assert.ok(initAt >= 0 && synthAt > initAt, "worker.js must have 'init' and 'synth' cases");
  const init = source.slice(initAt, synthAt);
  assert.match(init, /\bgen\s*=\s*generation\b/u, 'init must capture the generation before enqueuing');
  assert.match(init, /gen\s*!==\s*generation/u, 'queued init must be dropped when the generation changed');

  const resetAt = source.indexOf("case 'reset'");
  assert.ok(resetAt >= 0, "worker.js must have a 'reset' case");
  const reset = source.slice(resetAt, resetAt + 600);
  assert.match(reset, /queue\s*=\s*Promise\.resolve\s*\(\s*\)/u, "reset must drop queued work (queue = Promise.resolve())");
});

test('downloads are abortable and the engine passes a signal', () => {
  const cache = read('lib/piper/cache.js');
  assert.match(cache, /options\.signal/u, 'writeStream must accept options.signal');
  assert.match(cache, /signal\??\.aborted/u, 'writeStream must check signal.aborted');
  assert.match(cache, /removeEventListener[^(]*\(\s*['"]abort['"]/u, 'writeStream must remove its abort listener');

  const engine = read('lib/piper/engine.js');
  const downloadAt = engine.indexOf('async _download(');
  assert.ok(downloadAt >= 0, 'engine must define _download()');
  const download = engine.slice(downloadAt, downloadAt + 1400);
  assert.match(download, /writeStream\s*\(/u, '_download must call writeStream');
  assert.match(download, /\bsignal\b/u, '_download must pass a signal into writeStream');
});

test('popup status merge keeps the incoming error field', () => {
  const source = read('popup.js');
  const at = source.indexOf("message.type === 'status'");
  assert.ok(at >= 0, "popup.js must handle the 'status' event");
  const block = source.slice(at, at + 500);
  assert.match(block, /\berror\s*:/u, 'status merge must include an error field');
  assert.match(block, /message\.error/u, 'status merge must read error from the incoming event');
});

test('initNeural records statusTabId unconditionally (N5)', () => {
  const source = read('offscreen.js');
  const at = source.indexOf('function initNeural');
  assert.ok(at >= 0, 'offscreen.js must define initNeural()');
  const fn = source.slice(at, at + 1500);
  assert.match(fn, /state\.statusTabId\s*=\s*tabId\s*;/u, 'initNeural must assign state.statusTabId = tabId');
  assert.doesNotMatch(
    fn,
    /if\s*\(\s*tabId\s*!=\s*null\s*\)[^;]{0,120}?state\.statusTabId\s*=\s*tabId/u,
    'statusTabId must be assigned even when tabId is null (not guarded by if (tabId != null))',
  );
});
