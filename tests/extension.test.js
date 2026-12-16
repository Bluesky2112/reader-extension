// Static integrity checks for the unpacked Chrome MV3 extension.
//
// No browser and no network: every assertion reads files from disk relative to
// the repository root (anchored with import.meta.url, never process.cwd()).
//
// Version 3.1.0 replaced the Piper/VITS WASM engine (deleted lib/piper/**,
// vendor/**) with a Python native messaging host under host/. These checks pin
// that contract: manifest v3 permissions, the offscreen document, the host
// directory, and "no leftover Piper" across the shipped files.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  DEFAULTS,
  ENGINES,
  MSG,
  PLAYBACK_MSG,
  SPEAK_WATCHDOG_MS,
  TARGET,
  clampRate,
} from '../lib/constants.js';
import { HOST_NAME } from '../lib/native.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');
const read = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');
const readJson = (...parts) => JSON.parse(read(...parts));
const exists = (...parts) => existsSync(path.join(ROOT, ...parts));

// `tests/` is excluded from the source scans: this file names the removed
// modules on purpose. `.task/`/`.tm/` are task-manager metadata, not code.
const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  '.scratch',
  '.worktrees',
  '__pycache__',
  'tests',
  '.task',
  '.tm',
  'backups',
]);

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

const isJs = (file) => /\.(?:js|mjs|cjs)$/iu.test(file);
const isHtml = (file) => /\.html?$/iu.test(file);

const manifest = readJson('manifest.json');
const pkg = readJson('package.json');

/** Paths of the engine removed in 3.1.0; nothing shipped may point at them. */
const REMOVED_ENGINE = /lib\/piper|vendor\/(?:ort|piper)|why-piper\.html|piper_phonemize|ort\.wasm/iu;

// ---------------------------------------------------------------------------
// manifest: MV3 shape
// ---------------------------------------------------------------------------

test('manifest.json: MV3, version 3.1.0, every declared entry file exists', () => {
  assert.equal(manifest.manifest_version, 3, 'manifest_version must be 3');
  assert.equal(manifest.version, '3.1.0');
  assert.equal(pkg.version, manifest.version, 'package.json and manifest.json versions must agree');
  assert.equal(manifest.name, 'Read Aloud Lite');
  assert.ok(manifest.description?.length > 20, 'description must not be empty');
  assert.ok(Number(manifest.minimum_chrome_version) >= 116, 'offscreen documents need Chrome 116+');

  // MV2 leftovers would make the load fail.
  assert.ok(!('background' in manifest) || !('page' in manifest.background), 'MV3 has no background.page');
  assert.ok(!manifest.background?.scripts, 'MV3 has no background.scripts');
  assert.ok(!('browser_action' in manifest), 'browser_action is MV2');
  assert.ok(!('page_action' in manifest), 'page_action is MV2');

  // Service worker
  assert.equal(typeof manifest.background?.service_worker, 'string');
  assert.equal(manifest.background.type, 'module', 'the worker imports lib/*.js, so it must be a module');
  assert.ok(exists(manifest.background.service_worker), `missing ${manifest.background.service_worker}`);

  // Content script
  assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length > 0);
  for (const entry of manifest.content_scripts) {
    assert.ok(Array.isArray(entry.matches) && entry.matches.length > 0, 'content script needs matches');
    for (const file of [...(entry.js || []), ...(entry.css || [])]) {
      assert.ok(exists(file), `content script asset missing: ${file}`);
    }
  }
  assert.ok(manifest.content_scripts.some((entry) => (entry.js || []).includes('content.js')));

  // Popup + icons
  assert.equal(typeof manifest.action?.default_popup, 'string');
  assert.ok(exists(manifest.action.default_popup), `missing ${manifest.action.default_popup}`);
  for (const [size, iconPath] of Object.entries(manifest.icons || {})) {
    assert.ok(exists(iconPath), `icon ${size} missing: ${iconPath}`);
  }

  // Python is launched through the registry: the origin allow-list is derived
  // from this key, so install.ps1 needs a real DER-encoded RSA public key.
  assert.equal(typeof manifest.key, 'string', 'manifest.key keeps the extension id stable');
  assert.doesNotMatch(manifest.key, /-----(?:BEGIN|END)/u, 'key must be base64, not a PEM block');
  const der = Buffer.from(manifest.key, 'base64');
  assert.ok(der.length > 200, 'key must decode to an RSA public key');
  assert.deepEqual([...der.subarray(0, 2)], [0x30, 0x82], 'key must be DER SEQUENCE (long form)');
});

test('manifest permissions are exactly [storage, offscreen, nativeMessaging, contextMenus, clipboardRead, downloads]', () => {
  const { permissions } = manifest;
  assert.ok(Array.isArray(permissions));
  assert.deepEqual(
    [...permissions].sort(),
    ['clipboardRead', 'contextMenus', 'downloads', 'nativeMessaging', 'offscreen', 'storage'],
    'permissions must be exactly storage + offscreen + nativeMessaging + contextMenus + clipboardRead + downloads (WAV export, TEXT2SPEAK-19)',
  );

  // Nothing the extension does not use: every extra permission is a prompt.
  for (const forbidden of ['activeTab', 'tabs', 'scripting', 'unlimitedStorage', 'webRequest', 'webRequestBlocking']) {
    assert.ok(!permissions.includes(forbidden), `${forbidden} is not needed and must not be requested`);
  }

  // host_permissions is what lets the content script run on any page.
  assert.ok(Array.isArray(manifest.host_permissions), 'host_permissions must be declared');
  for (const pattern of manifest.host_permissions) {
    assert.match(pattern, /^(?:<all_urls>|\*|https?):?/u, `bad host permission: ${pattern}`);
  }
});

test('manifest CSP: self only, no wasm/remote leftovers', () => {
  const csp = manifest.content_security_policy?.extension_pages;

  // Piper needed `wasm-unsafe-eval`; the native host means no WASM runs in the
  // browser at all, so the manifest may now rely on Chrome's MV3 default
  // (`script-src 'self'; object-src 'self'`). If a policy is declared it must be
  // at least as strict as that default.
  if (typeof csp === 'string') {
    assert.match(csp, /script-src\s+'self'/u, 'CSP script-src must be self');
    assert.doesNotMatch(csp, /(?:wasm-)?unsafe-eval|unsafe-inline|https?:/u, 'CSP must not allow eval, inline or remote code');
  }

  // No script may come from the network, and no EVAL anywhere in the manifest.
  assert.doesNotMatch(JSON.stringify(manifest), /(?:wasm-)?unsafe-eval/u, 'Piper needed wasm-unsafe-eval; nothing here evaluates WASM');

  // Cross-origin isolation existed only for the threaded ORT runtime. Leaving
  // it on breaks every page that embeds no CORP headers.
  assert.ok(!('cross_origin_embedder_policy' in manifest), 'COEP belonged to the removed WASM runtime');
  assert.ok(!('cross_origin_opener_policy' in manifest), 'COOP belonged to the removed WASM runtime');

  // No web-accessible vendor bundles are shipped any more.
  assert.ok(!('web_accessible_resources' in manifest), 'the extension exposes no bundled runtime assets');
});

test('manifest.json references nothing from the removed Piper engine', () => {
  const text = JSON.stringify(manifest);
  assert.doesNotMatch(text, REMOVED_ENGINE, 'manifest still points at a deleted Piper/vendor path');
  assert.doesNotMatch(text, /\.onnx|\.wasm|\.data\b/u, 'the model/WASM runtime is not shipped in the extension');
  assert.doesNotMatch(text, /piper/iu);
});

// ---------------------------------------------------------------------------
// repository: the old engine is really gone
// ---------------------------------------------------------------------------

test('the removed engine directories and files no longer exist', () => {
  assert.ok(!exists('lib', 'piper'), 'lib/piper/** was deleted');
  assert.ok(!exists('vendor'), 'vendor/** was deleted');
  assert.ok(!exists('docs', 'why-piper.html'), 'docs/why-piper.html was deleted');

  // No bundled model or WASM runtime anywhere in the extension tree.
  const binary = walk(ROOT).filter((file) => /\.(?:onnx|wasm|data)$/iu.test(file));
  assert.deepEqual(binary.map(rel), [], 'the extension must not ship model/WASM blobs');
});

test('shipped JS/HTML/host files never reference the removed engine', () => {
  const files = walk(ROOT).filter(
    (file) => isJs(file) || isHtml(file) || /\.(?:py|ps1|cmd|json|txt)$/iu.test(file),
  );
  assert.ok(files.length > 10, 'expected to scan the shipped sources');

  const violations = [];
  for (const file of files) {
    const name = rel(file);
    // The docs (markdown) are checked separately: history is allowed there.
    if (/\.md$/iu.test(name)) continue;
    const text = readFileSync(file, 'utf8');
    if (REMOVED_ENGINE.test(text)) violations.push(name);
    if (/new\s+Worker\s*\(\s*['"]lib\/piper/iu.test(text)) violations.push(`${name} (spawns a Piper worker)`);
  }
  assert.deepEqual(violations, [], 'shipped files must not import or point at the deleted engine');
});

// ---------------------------------------------------------------------------
// docs: history is fine, advertising deleted paths is not
// ---------------------------------------------------------------------------

test('docs may mention the old engine only as removed', () => {
  const docs = walk(ROOT).filter((file) => /\.md$/iu.test(rel(file)));
  assert.ok(docs.length > 0, 'expected at least one markdown doc');

  const REMOVAL = /x[oó][áa]|\bremoved\b|\bdeleted\b|\bretired\b|no longer|kh[ôo]ng c[òo]n|thay th[ếe]/iu;
  const problems = [];

  for (const file of docs) {
    const name = rel(file);
    const lines = readFileSync(file, 'utf8').split(/\r?\n/u);
    lines.forEach((line, index) => {
      if (!REMOVED_ENGINE.test(line)) return;
      const window = lines.slice(index, index + 3).join(' ');
      if (!REMOVAL.test(window)) problems.push(`${name}:${index + 1}: ${line.trim()}`);
    });

    // A link is a promise that the file exists - point it at the history docs
    // (docs/why-vieneu.md) instead of a deleted page.
    for (const match of readFileSync(file, 'utf8').matchAll(/\]\(([^)\s]+)\)/gu)) {
      if (!REMOVED_ENGINE.test(match[1])) continue;
      const target = match[1].split('#')[0];
      assert.ok(exists(target), `${name}: link to a deleted file: ${match[1]}`);
    }
  }

  assert.deepEqual(problems, [], 'every mention of a deleted engine path must say it was removed');
});

// ---------------------------------------------------------------------------
// native host package
// ---------------------------------------------------------------------------

test('host/ ships the installable native host package', () => {
  // launcher.cmd is deliberately absent: install.ps1 generates it per machine.
  const required = [
    'host.py',
    'tts_engine.py',
    'install.ps1',
    'uninstall.ps1',
    'manifest.template.json',
    'requirements.txt',
  ];
  for (const file of required) {
    assert.ok(exists('host', file), `host/${file} is required to install the host`);
    assert.ok(read('host', file).length > 0, `host/${file} must not be empty`);
  }

  // The host manifest Chrome reads is generated from this template.
  const template = readJson('host', 'manifest.template.json');
  assert.equal(template.type, 'stdio', 'native messaging hosts are stdio processes');
  assert.equal(typeof template.path, 'string', 'the launcher path is derived at install time');
  assert.ok(Array.isArray(template.allowed_origins) && template.allowed_origins.length > 0);
  for (const origin of template.allowed_origins) {
    assert.match(origin, /^chrome-extension:\/\//u, `bad allowed origin: ${origin}`);
  }
  assert.ok('name' in template && 'path' in template, 'name/path are placeholders filled by install.ps1');
  assert.doesNotMatch(JSON.stringify(template), /piper/iu, 'the host manifest must not mention Piper');

  // install.ps1 must register the name the extension connects to.
  assert.match(
    read('host', 'install.ps1'),
    new RegExp(`(?:\\$HostName\\s*=\\s*['"]|)${HOST_NAME.replace(/\./gu, '\\.')}`, 'u'),
    `install.ps1 must register ${HOST_NAME}`,
  );

  // .. and uninstall.ps1 must be able to remove it again.
  assert.match(read('host', 'uninstall.ps1'), /com\.readaloudlite\.host|HOST_NAME|\$HostName/u);
});

test('host/launcher.cmd is generated by install.ps1, never committed', () => {
  // The launcher bakes the absolute python/model/voices paths of ONE machine, so
  // a committed copy would be wrong everywhere else (and would leak a private
  // checkout path). install.ps1 resolves the three paths and writes the file.
  assert.ok(
    !exists('host', 'launcher.cmd'),
    'host/launcher.cmd must not be committed: install.ps1 generates it on each machine',
  );

  const ignored = read('.gitignore')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  assert.ok(
    ignored.includes('host/launcher.cmd') || ignored.includes('/host/launcher.cmd'),
    `.gitignore must ignore the generated host/launcher.cmd (saw: ${ignored.join(' | ')})`,
  );

  const install = read('host', 'install.ps1');
  assert.match(install, /GENERATED by host\/install\.ps1/u, 'install.ps1 must mark the launcher as generated');
  assert.match(install, /Join-Path\s+\$hostDir\s+'launcher\.cmd'/u, 'install.ps1 must place launcher.cmd in the install dir');
  assert.match(install, /WriteAllText\(\s*\$launcherPath/u, 'install.ps1 must write the generated launcher');

  // Generated, never copied from the repo: the copy list has no launcher.
  const copied = install.match(/foreach\s*\(\s*\$file\s+in\s+@\(([^)]*)\)\s*\)/u);
  assert.ok(copied, 'install.ps1 must list the host files it copies');
  assert.doesNotMatch(copied[1], /launcher/iu, 'launcher.cmd must be generated, not copied');

  // The generated body interpolates the detected paths and must not embed any
  // literal absolute path (the removed dev checkout in particular).
  const template = install.slice(install.indexOf('$launcher = @('), install.indexOf('$launcherPath ='));
  assert.ok(template.length > 0, 'install.ps1 must build the launcher from a template');
  for (const resolved of ['python', 'model', 'voices']) {
    assert.match(
      template,
      new RegExp(`\\$\\(\\$${resolved}\\.Path\\)`, 'u'),
      `the generated launcher must interpolate the resolved ${resolved} path`,
    );
  }
  assert.doesNotMatch(template, /\bF:\\{1,2}/u, 'the launcher template must not hardcode the removed dev checkout drive');
  assert.doesNotMatch(template, /[A-Za-z]:\\/u, 'the launcher template must not embed a literal absolute path');
});

test('host/tts_engine.py is a pure local engine (no remote fetch of the model)', () => {
  const engine = read('host', 'tts_engine.py');

  // 48 kHz VieNeu v3 Turbo, Vietnamese voices from the user's own install.
  assert.match(engine, /^SAMPLE_RATE\s*=\s*48_000$/mu);
  assert.match(engine, /^DEFAULT_VOICE\s*=\s*"Adam bựa"$/mu);
  assert.match(engine, /^MAX_TEXT\s*=\s*20_000$/mu);

  // The old engine downloaded models from HuggingFace; that is gone.
  assert.doesNotMatch(engine, /https?:\/\/[^\s"']*piper|hf\.co|huggingface\.co\/[^\s"']*\.onnx/iu);
});

// ---------------------------------------------------------------------------
// offscreen document (audio + native port)
// ---------------------------------------------------------------------------

test('offscreen.html exists, is a module, and background.js creates it for audio', () => {
  assert.ok(exists('offscreen.html'));
  assert.match(read('offscreen.html'), /<script[^>]+type=["']module["'][^>]+src=["']offscreen\.js["']/iu);

  const background = read('background.js');
  assert.match(background, /offscreen\.html/u, 'background.js must know the offscreen URL');
  assert.match(background, /chrome\.offscreen\s*\.\s*createDocument\s*\(/u, 'background.js must create the document');
  assert.match(background, /['"]AUDIO_PLAYBACK['"]/u, 'the offscreen reason must be AUDIO_PLAYBACK');
  assert.doesNotMatch(background, /['"]WORKERS['"]/u, 'WORKERS was only needed by the removed WASM engine');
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
  assert.match(background, /chrome\.storage\.sync\.get\s*\(/u, 'background.js must read settings from chrome.storage.sync');
  assert.match(background, /settings\s*=\s*await\s+readSettings\s*\(/u, 'background.js must attach the settings snapshot');
  assert.match(offscreen, /message\?\.settings/u, 'offscreen.js must merge the forwarded settings');
});

test('the native port lives in the service worker and frames are relayed to the offscreen document', () => {
  // Chromium gives offscreen documents only the chrome.runtime messaging subset:
  // `typeof chrome.runtime.connectNative` is 'function' in the service worker and
  // in extension pages, and 'undefined' in offscreen.html (tests/e2e/edge-native.mjs
  // proves that per run). So the port must live in background.js and every host
  // frame reaches the player as a MSG.NATIVE_FRAME message.
  const background = read('background.js');
  const offscreen = read('offscreen.js');

  assert.match(background, /chrome\.runtime\.connectNative\s*\(\s*HOST_NAME\s*\)/u, 'the service worker must open the port');

  // The offscreen document documents the restriction in comments, so strip those
  // before asserting the call is really absent (the same rule the chrome.storage
  // guard uses).
  const stripJsComments = (source) =>
    source
      .replace(/\/\*[\s\S]*?\*\//gu, ' ')
      .replace(/(^|[^:])\/\/[^\n\r]*/gu, '$1');
  assert.doesNotMatch(
    stripJsComments(offscreen),
    /chrome\.runtime\.connectNative/u,
    'offscreen documents cannot use native messaging',
  );

  // Speak request: exactly the fields host.py reads.
  const speakAt = background.indexOf("type: 'speak'");
  assert.ok(speakAt >= 0, "background.js must post a 'speak' frame");
  const speak = background.slice(speakAt, speakAt + 300);
  assert.match(speak, /\brequest_id\s*:/u, 'speak frame is missing request_id');
  assert.match(speak, /\btext\b/u, 'speak frame is missing text');
  assert.match(speak, /\bvoice_id\s*:/u, 'speak frame is missing voice_id');
  assert.match(speak, /\bspeed\s*:/u, 'speak frame is missing speed');

  // Stop: the offscreen document asks the worker, the worker tells the host.
  assert.match(offscreen, /type:\s*MSG\.NATIVE_STOP/u, 'cancelActive must ask background.js to stop');
  assert.match(background, /postHost\(\s*\{\s*type:\s*'stop'/u, 'background.js must forward stop to the host');

  // Frame relay in both directions.
  assert.match(background, /type:\s*MSG\.NATIVE_FRAME/u, 'background.js must relay host frames');
  assert.match(background, /target:\s*TARGET\.OFFSCREEN/u, 'host frames are addressed to the offscreen document');
  assert.match(offscreen, /case MSG\.NATIVE_FRAME:/u, 'offscreen.js must consume the relayed frames');
  for (const message of ['NATIVE_SPEAK', 'NATIVE_STOP', 'NATIVE_VOICES', 'NATIVE_STATUS', 'NATIVE_WARM']) {
    assert.match(offscreen, new RegExp(`MSG\\.${message}\\b`, 'u'), `offscreen.js must use MSG.${message}`);
    assert.match(background, new RegExp(`case MSG\\.${message}:`, 'u'), `background.js must handle MSG.${message}`);
  }

  // Only extension pages may drive the host: a content script reports a tab.
  assert.match(background, /isExtensionPage\s*\(/u, 'native messages must be restricted to extension pages');

  // Frames arrive out of order after a reconnect/cancel: play them in `seq`
  // order, one decode at a time.
  assert.match(offscreen, /active\.inbox\.set\(\s*message\.seq\s*,\s*message\s*\)/u, 'frames must be buffered by seq');
  assert.match(offscreen, /while\s*\(\s*active\.inbox\.has\(\s*active\.nextSeq\s*\)\s*\)/u, 'frames must be drained in seq order');
  assert.match(offscreen, /active\.decodeChain\s*=\s*active\.decodeChain\s*\.then/u, 'decoding must be serialised');

  // Terminal frames.
  assert.match(offscreen, /message\.done\s*===\s*true/u, 'a done frame finishes the read');
  assert.match(offscreen, /if\s*\(\s*code\s*===\s*'CANCELLED'\s*\)\s*return/u, 'a stop we asked for is not an error');
  assert.match(offscreen, /MODEL_MISSING/u, 'host-level errors must recognise a missing model');
  assert.match(offscreen, /startSystem\s*\(\s*base\s*,\s*reason\s*\)/u, 'engine "auto" must fall back to the OS voice');
});

test('background.js forwards settings only for the messages that need them', () => {
  const source = read('background.js');

  const setLiteral = source.match(/NEEDS_SETTINGS\s*=\s*new\s+Set\(\s*\[([^\]]*)\]/u);
  assert.ok(setLiteral, 'background.js must declare NEEDS_SETTINGS as a Set literal');
  const body = setLiteral[1];
  for (const key of ['SPEAK', 'WARM']) {
    assert.match(body, new RegExp(`\\b${key}\\b`, 'u'), `NEEDS_SETTINGS must include MSG.${key}`);
  }
  // STATUS/VOICES/STOP are cheap and must not re-read storage on every call.
  for (const key of ['STOP', 'STATUS', 'VOICES']) {
    assert.doesNotMatch(body, new RegExp(`\\b${key}\\b`, 'u'), `NEEDS_SETTINGS must not include MSG.${key}`);
  }

  // The engine mode survives a settings round-trip.
  assert.match(source, /\.\.\.DEFAULTS/u, 'background.js must merge settings over DEFAULTS');

  // The retry regex only covers connection-establishment races; retrying a
  // closed message port would repeat work that already completed.
  const codeLines = source.split(/\r?\n/u).filter((line) => !line.trimStart().startsWith('//'));
  const retryRegexLine = codeLines.find((line) => /\/[^/\n]*Receiving end does not exist[^/\n]*\/[a-z]*/u.test(line));
  assert.ok(retryRegexLine, 'background.js must retry on a "Receiving end does not exist" regex literal');
  assert.match(retryRegexLine, /Could not establish connection/u, 'the generic connection race is the same failure');
  assert.doesNotMatch(retryRegexLine, /message port closed/iu, 'retry regex must not include "message port closed"');
});

// ---------------------------------------------------------------------------
// content script / popup
// ---------------------------------------------------------------------------

test('content.js literals match TARGET/MSG from lib/constants.js', () => {
  // Content scripts cannot import ES modules, so content.js repeats the
  // message/target strings. This guards those literals against drift.
  const source = read('content.js');
  const quoted = (value) => new RegExp(`['"\`]${value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}['"\`]`, 'u');

  for (const [name, value] of [
    ['TARGET.BACKGROUND', TARGET.BACKGROUND],
    ['TARGET.UI', TARGET.UI],
    ['MSG.SPEAK', MSG.SPEAK],
    ['MSG.STOP', MSG.STOP],
    ['MSG.WARM', MSG.WARM],
  ]) {
    assert.match(source, quoted(value), `content.js must use the literal '${value}' (${name})`);
  }

  // The removed download UI must not come back.
  assert.doesNotMatch(source, /MODEL_DOWNLOAD|MODEL_REMOVE|INSTALL_MODEL/iu);
});

test('watchdog: constants stay in sync and the callback cancels playback', () => {
  assert.equal(SPEAK_WATCHDOG_MS, 35_000);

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
  assert.match(block[1], /\bstopReading\s*\(/u, 'watchdog must call stopReading(), not just hide the UI');
});

test('popup.js persists every setting it edits', () => {
  const source = read('popup.js');

  // Settings shape comes from DEFAULTS, never from ad-hoc literals.
  assert.match(source, /chrome\.storage\.sync\.get\(\s*DEFAULTS\s*\)/u, 'popup.js must read the documented defaults');
  for (const key of ['isEnabled', 'engine', 'voiceId', 'systemVoiceName', 'preload', 'rate']) {
    assert.match(
      source,
      new RegExp(`chrome\\.storage\\.sync\\.set\\(\\s*\\{[^}]*\\b${key}\\b`, 'u'),
      `popup.js must persist ${key}`,
    );
  }

  // Engine options come from ENGINES, the slider from clampRate().
  assert.match(source, /ENGINES|\[\s*'auto'\s*,\s*'native'\s*,\s*'system'\s*\]/u);
  assert.match(source, /clampRate\s*\(/u, 'the rate slider must be clamped by lib/constants.js');

  const html = read('popup.html');
  const slider = html.match(/<input[^>]+id=["']rate["'][^>]*>/iu);
  assert.ok(slider, 'popup.html must have the rate slider');
  assert.match(slider[0], /min=["']0\.5["']/u, 'slider minimum must match the clamp');
  assert.match(slider[0], /max=["']2["']/u, 'slider maximum must match the clamp');
  assert.equal(clampRate(0.5), 0.5);
  assert.equal(clampRate(2), 2);

  // Voice catalogue is whatever the host reports (25 voices on a default install).
  assert.match(source, /MSG\.VOICES/u, 'popup.js must ask for the host catalogue');
  assert.match(source, /offline/u, 'popup.js must show the offline badge from the host payload');
});

test('popup "install host" link points at a shipped doc', () => {
  const source = read('popup.js');
  const match = source.match(/getURL\(\s*['"]([^'"]+)['"]\s*\)/u);
  assert.ok(match, 'popup.js must resolve its docs link through chrome.runtime.getURL');

  const target = match[1];
  assert.ok(exists(target), `popup links to a missing file: ${target}`);
  assert.match(target, /\.md$/u, 'the install hint is a markdown doc');
  assert.doesNotMatch(target, REMOVED_ENGINE, 'the docs link must not point at the deleted Piper page');
});

// ---------------------------------------------------------------------------
// HTML / module graph
// ---------------------------------------------------------------------------

test('HTML script tags are local, existing modules (no remote scripts)', () => {
  const scriptRe = /<script\b([^>]*)>/giu;
  const srcRe = /\bsrc\s*=\s*["']([^"']+)["']/iu;
  const htmlFiles = walk(ROOT).filter(isHtml);
  assert.ok(htmlFiles.length >= 3, 'popup.html, offscreen.html and options.html must exist');

  let seen = 0;
  const pagesWithScripts = [];
  for (const file of htmlFiles) {
    const html = readFileSync(file, 'utf8');
    for (const match of html.matchAll(scriptRe)) {
      const attrs = match[1];
      const src = attrs.match(srcRe)?.[1];
      if (!src) continue; // inline script: none allowed, checked below
      seen += 1;
      pagesWithScripts.push(rel(file));
      assert.ok(!/^(?:https?:)?\/\//iu.test(src), `${rel(file)}: refuses remote script "${src}"`);
      const target = path.resolve(path.dirname(file), src);
      assert.ok(existsSync(target), `${rel(file)}: script "${src}" does not exist`);
      assert.match(attrs, /\btype\s*=\s*["']module["']/iu, `${rel(file)}: "${src}" imports ESM, so type=module is required`);
    }
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?[^\s<][\s\S]*?<\/script>/iu, `${rel(file)}: inline scripts are not allowed`);
  }
  assert.equal(seen, 3, 'exactly popup.html, offscreen.html and options.html load one module each (TEXT2SPEAK-20)');
  assert.deepEqual(
    [...pagesWithScripts].sort(),
    ['offscreen.html', 'options.html', 'popup.html'],
    'every extension page (popup, offscreen, options) loads exactly one local module script',
  );
});

test('every relative import / new URL() resolves to an existing file', () => {
  const files = walk(ROOT).filter(isJs);

  const resolveSpecifier = (file, spec) => {
    const clean = spec.split(/[?#]/u)[0];
    const target = path.resolve(path.dirname(file), clean);
    assert.ok(existsSync(target), `${rel(file)}: cannot resolve "${spec}" -> ${rel(target)}`);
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

test('no shipped file loads anything from the network', () => {
  // 3.1.0 is fully local: no model download, no CDN, no analytics endpoint.
  const shipped = walk(ROOT).filter((file) => isJs(file) || isHtml(file));
  const offenders = [];

  for (const file of shipped) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/https?:\/\/[^\s"'`)]+/gu)) {
      // A bare "http://" inside a comment is still suspicious: keep it strict.
      offenders.push(`${rel(file)}: ${match[0]}`);
    }
  }

  assert.deepEqual(offenders, [], 'shipped JS/HTML must not contain remote URLs');
});

// ---------------------------------------------------------------------------
// package.json
// ---------------------------------------------------------------------------

test('package.json: ESM project with a node --test script', () => {
  assert.equal(pkg.type, 'module', 'package must be type=module');
  assert.equal(typeof pkg.scripts?.test, 'string', 'package must define scripts.test');
  assert.match(pkg.scripts.test, /node\s+--test/u, 'test script must use node --test');
  assert.match(pkg.scripts.test, /tests\//u, 'test script must target tests/');
});

// ---------------------------------------------------------------------------
// settings contract used by the manifest-facing code
// ---------------------------------------------------------------------------

test('constants the manifest relies on stay consistent', () => {
  assert.ok(ENGINES.includes(DEFAULTS.engine), 'DEFAULTS.engine must be a known mode');
  assert.ok(DEFAULTS.preload === true, 'preload defaults to on (model warm at browser start)');

  // background.js migrates the Piper-era values instead of keeping them.
  const background = read('background.js');
  assert.match(background, /stored\.engine\s*===\s*'neural'/u, "legacy engine 'neural' must be migrated");
  assert.match(background, /DEFAULT_VOICE_ID/u, 'legacy Piper voice ids must fall back to the VieNeu default');
});

// ---------------------------------------------------------------------------
// native host integration: stable id, removed helper, popup and warm path
// ---------------------------------------------------------------------------

test('manifest key: a 294-byte DER public key yields the registry extension id', () => {
  // The id in the host manifest's allowed_origins is derived from this key, so
  // both sides must agree without hardcoding the id in the host installer.
  const der = Buffer.from(manifest.key, 'base64');
  assert.equal(der.length, 294, 'the shipped key is a 294-byte RSA SPKI DER');
  assert.deepEqual([...der.subarray(0, 2)], [0x30, 0x82], 'DER SEQUENCE, long form');

  const hash = createHash('sha256').update(der).digest();
  const alphabet = 'abcdefghijklmnop';
  let id = '';
  for (let i = 0; i < 16; i += 1) id += alphabet[hash[i] >> 4] + alphabet[hash[i] & 15];

  assert.match(id, /^[a-p]{32}$/u, 'a Chrome extension id is 32 chars from a-p');
  assert.equal(id, 'pdmeknndpimcnadgifpdenmonhpdnbfe', 'the registry allowed_origins is derived from this id');

  // When the host is installed on this machine, prove the registry agrees.
  const nativeManifest = path.join(
    process.env.LOCALAPPDATA || '',
    'ReadAloudLite',
    'native',
    `${HOST_NAME}.json`,
  );
  if (existsSync(nativeManifest)) {
    const host = JSON.parse(readFileSync(nativeManifest, 'utf8'));
    assert.equal(host.name, HOST_NAME, 'the host manifest name must match lib/native.js');
    assert.ok(
      host.allowed_origins.includes(`chrome-extension://${id}/`),
      `allowed_origins must contain chrome-extension://${id}/`,
    );
    assert.ok(
      /\.(?:cmd|exe)$/iu.test(host.path),
      `the host path must be an executable launcher Chrome can spawn (got ${host.path})`,
    );
  }
});

test('lib/wav.js is the TEXT2SPEAK-19 pure WAV helper imported only by background.js and offscreen.js', () => {
  // The Piper/WASM era helper was removed in 3.1.0; TEXT2SPEAK-19 deliberately
  // re-adds lib/wav.js as the pure PCM/WAV + base64 helper (no WASM, no Node
  // APIs, no logging): background.js merges the host frames and chunks the
  // finished WAV, offscreen.js decodes the chunks and builds the download Blob.
  assert.ok(exists('lib', 'wav.js'), 'lib/wav.js must exist for WAV export (TEXT2SPEAK-19)');
  const wavSource = read('lib', 'wav.js');
  assert.doesNotMatch(
    wavSource,
    REMOVED_ENGINE,
    'lib/wav.js must not reference the removed Piper/WASM engine',
  );
  assert.doesNotMatch(wavSource, /\.onnx|\.wasm|piper/iu, 'lib/wav.js is a pure JS helper');
  assert.doesNotMatch(
    wavSource,
    /\bconsole\s*\./u,
    'lib/wav.js must never log (it processes user text audio)',
  );

  // Only the service worker and the offscreen staging document import it:
  // content/offscreen/popup must keep content.js and popup.js free of it.
  const shipped = walk(ROOT).filter((file) => isJs(file) || isHtml(file));
  const offenders = shipped
    .filter((file) => /(?:^|[\\/])wav\.js/u.test(readFileSync(file, 'utf8')))
    .map(rel);
  assert.deepEqual(
    offenders,
    ['background.js', 'offscreen.js'],
    'only background.js and offscreen.js may import lib/wav.js',
  );
  assert.match(
    read('background.js'),
    /import\s*\{[^}]*\}\s*from\s*['"]\.\/lib\/wav\.js['"]/u,
    'background.js must import the pure WAV helper via ESM',
  );
  const offscreenImport = read('offscreen.js').match(
    /import\s*\{([^}]*)\}\s*from\s*['"]\.\/lib\/wav\.js['"]/u,
  );
  assert.ok(offscreenImport, 'offscreen.js must import the WAV helpers via ESM');
  assert.match(offscreenImport[1], /\bWAV_MIME\b/u, 'offscreen.js must import WAV_MIME');
  assert.match(offscreenImport[1], /\bbase64ToBytes\b/u, 'offscreen.js must import base64ToBytes');
});

test('content.js selection normalisation keeps punctuation and paragraph newlines', () => {
  const source = read('content.js');

  // The normaliser is executed, not pattern-matched: punctuation and newlines
  // are what make the host insert real pauses, so collapsing them would be a
  // silent quality regression.
  const marker = "const raw = String(selection ?? '')";
  const start = source.indexOf(marker);
  assert.ok(start >= 0, 'content.js must normalise the selection into `raw`');
  const end = source.indexOf(';', start);
  assert.ok(end > start, 'the normaliser expression must terminate');
  const expression = source.slice(start + 'const raw = '.length, end);
  const normalise = new Function('selection', `return ${expression};`);

  assert.equal(
    normalise('  Xin chào,\u00a0bạn.  Dòng thứ hai?\n\nĐoạn ba!\tCuối…  '),
    'Xin chào, bạn. Dòng thứ hai?\nĐoạn ba! Cuối…',
    'NBSP -> space, runs of spaces collapse, blank lines -> one newline, punctuation survives',
  );
  assert.equal(normalise('a\nb'), 'a\nb', 'a single newline (paragraph hint) must survive');
  assert.equal(normalise('a, b; c: d — e.'), 'a, b; c: d — e.', 'punctuation must not be stripped');
  for (const mark of [',', '.', '?', '!', '…']) {
    assert.ok(normalise(`x${mark}`).includes(mark), `punctuation ${mark} must survive normalisation`);
  }

  // The normaliser is on the mouseup hot path.
  assert.match(source, /function onMouseUp[\s\S]{0,600}selectedText\(\)/u);
});

test('popup renders the host voice catalogue, the preload switch and three engine modes', () => {
  const html = read('popup.html');

  // Engine modes come from lib/constants.js; the engine select offers exactly ENGINES.
  const engineSelect = html.match(/<select[^>]*id=["']engineSelect["'][^>]*>([\s\S]*?)<\/select>/u);
  assert.ok(engineSelect, 'popup.html must have #engineSelect');
  const options = [...engineSelect[1].matchAll(/<option\s+value=["']([^"']+)["']/gu)].map(
    (match) => match[1],
  );
  assert.deepEqual(options, ENGINES, 'popup must offer exactly auto|native|system');

  const preload = html.match(/<input[^>]*id=["']preloadToggle["'][^>]*>/u)?.[0];
  assert.ok(preload, 'popup.html must have the preload checkbox (#preloadToggle)');
  assert.match(preload, /type=["']checkbox["']/u, 'the preload control must be a checkbox');
  assert.match(html, /id=["']voiceSelect["']/u, 'popup must have the voice select');
  assert.match(html, /id=["']engineStatus["']/u, 'popup must have the engine indicator');

  const popup = read('popup.js');
  assert.match(popup, /MSG\.VOICES/u, 'popup.js must ask the background for the host catalogue');
  assert.match(popup, /preloadToggle\.checked\s*=/u, 'popup.js must render the stored preload flag');
  assert.match(popup, /voiceSelect\.appendChild/u, 'popup.js must render one <option> per host voice');
  assert.match(popup, /offline/u, 'each voice must state whether it is local/offline');
});

test('background.js preloads the native host at browser start (preload setting)', () => {
  const source = read('background.js');

  // "Bấm là đọc ngay": the model is loaded when the browser starts, not on click.
  assert.match(
    source,
    /if\s*\(\s*settings\.preload\s*&&\s*settings\.engine\s*!==\s*'system'\s*\)\s*warmEngine\(\)/u,
    'boot() must warm the host when preload is on and the engine is not forced to OS voice',
  );
  assert.match(source, /chrome\.runtime\.onInstalled\.addListener\(\s*boot\s*\)/u);
  assert.match(source, /chrome\.runtime\.onStartup\.addListener\(\s*boot\s*\)/u);

  // Turning preload off must actually stop the host, not just hide the switch.
  assert.match(source, /changes\.preload/u);
  assert.match(source, /closeOffscreen\s*\(/u);
});

test('the extension keeps the bounded reconnect and OS-voice fallback (wherever the port lives)', () => {
  // The native port may live in the service worker or the offscreen document
  // (Chrome's offscreen documents do not expose connectNative), so the policy is
  // asserted across both modules: the location is an implementation detail.
  const code = `${read('background.js')}\n${read('offscreen.js')}`;
  assert.match(code, /RECONNECT_DELAYS_MS\[\s*native\.attempts\s*\]/u, 'reconnect must use the documented schedule');
  assert.match(code, /native\.attempts\s*>=\s*RECONNECT_DELAYS_MS\.length/u, 'reconnect must be bounded');
  assert.match(code, /isNativeUnavailableError\s*\(/u, '"not found"/"forbidden" must disable native for the session');
  assert.match(code, /speechSynthesis\.speak\s*\(/u, 'the OS voice is the documented fallback');
  assert.match(code, /startSystem\s*\(/u, 'auto mode must be able to fall back mid-request');
});

test('package.json exposes the real-Edge E2E gate and it stays dependency-free', () => {
  assert.equal(pkg.scripts?.['test:e2e'], 'node tests/e2e/edge-native.mjs', 'npm run test:e2e must drive the Edge E2E');
  assert.ok(exists('tests', 'e2e', 'edge-native.mjs'), 'tests/e2e/edge-native.mjs must exist');

  const e2e = read('tests', 'e2e', 'edge-native.mjs');
  assert.doesNotMatch(e2e, /\b(?:from|require\()\s*['"](?:puppeteer|playwright)['"/]/u, 'the E2E must not add a browser automation dependency');
  assert.match(e2e, /--load-extension/u, 'the E2E loads the unpacked extension');
  assert.match(e2e, /Input\.dispatchMouseEvent/u, 'the E2E clicks with trusted CDP input events');
  assert.match(e2e, /chrome\.runtime\.connectNative|connectNative/u, 'the E2E must diagnose the offscreen native-port risk');
});

// ---------------------------------------------------------------------------
// playback controls: pause/resume + live rate/voice + floating controls
// ---------------------------------------------------------------------------

test('content.js wires the floating pause/stop controls with literal playback messages', () => {
  const source = read('content.js');
  const quoted = (value) => new RegExp(`['"\`]${value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}['"\`]`, 'u');

  // Content scripts cannot import ES modules, so they repeat the PLAYBACK_MSG
  // literals; this guards them against drift just like the MSG literals.
  for (const value of [PLAYBACK_MSG.PAUSE, PLAYBACK_MSG.RESUME]) {
    assert.match(source, quoted(value), `content.js must use the literal '${value}'`);
  }

  for (const id of ['fb-reader-controls', 'fb-reader-pause', 'fb-reader-stop']) {
    assert.match(source, quoted(id), `content.js must pin the floating control id '${id}'`);
  }

  assert.match(
    source,
    /playbackState\s*===\s*'paused'\s*\?\s*'[^']*Tiếp tục'\s*:\s*'[^']*Tạm dừng'/u,
    'the pause button label must flip between Tạm dừng and Tiếp tục from playbackState',
  );
  assert.match(source, /Tạm dừng/u, 'the pause control must be labelled Tạm dừng');
  assert.match(source, /Tiếp tục/u, 'the paused control must switch to Tiếp tục');

  assert.match(
    source,
    /event\.key\s*!==\s*'Escape'[\s\S]{0,200}stopReading\s*\(\s*\)/u,
    'Esc must still call stopReading()',
  );
});

test('content.js disables the watchdog while paused', () => {
  const source = read('content.js');

  assert.match(
    source,
    /if\s*\(\s*!speaking\s*\|\|\s*playbackState\s*===\s*'paused'\s*\)\s*return\s*;/u,
    'armWatchdog() must return early while paused',
  );
  assert.match(
    source,
    /if\s*\(\s*playbackState\s*===\s*'paused'\s*\)\s*clearWatchdog\s*\(\s*\)/u,
    'entering paused must clear the running watchdog',
  );
  assert.match(
    source,
    /if\s*\(\s*speaking\s*&&\s*playbackState\s*!==\s*'paused'\s*\)\s*armWatchdog\s*\(\s*\)/u,
    'alive/engine pulses must not re-arm the watchdog while paused',
  );
  assert.match(
    source,
    /message\.type\s*===\s*'playback'[\s\S]{0,300}?applyPlaybackState\s*\(/u,
    'content.js must apply playback events (which pause/resume the watchdog)',
  );
});

test('background.js attaches settings to PLAYBACK_MSG.UPDATE and relays live rate/voice changes', () => {
  const source = read('background.js');

  const setLiteral = source.match(/NEEDS_SETTINGS\s*=\s*new\s+Set\(\s*\[([^\]]*)\]/u);
  assert.ok(setLiteral, 'background.js must declare NEEDS_SETTINGS as a Set literal');
  assert.match(
    setLiteral[1],
    /\bPLAYBACK_MSG\.UPDATE\b/u,
    'NEEDS_SETTINGS must include PLAYBACK_MSG.UPDATE so updates carry a settings snapshot',
  );

  const listenerAt = source.indexOf('chrome.storage.onChanged.addListener');
  assert.ok(listenerAt >= 0, 'background.js must listen to chrome.storage.onChanged');
  const listener = source.slice(listenerAt);

  assert.match(
    listener,
    /changes\.rate\s*\|\|\s*changes\.voiceId\s*\|\|\s*changes\.systemVoiceName/u,
    'the storage listener must react to rate, voiceId and systemVoiceName',
  );
  assert.match(
    listener,
    /type:\s*PLAYBACK_MSG\.UPDATE/u,
    'storage changes while reading must be forwarded as PLAYBACK_MSG.UPDATE',
  );
  assert.match(
    listener,
    /hasOffscreenDocument\s*\(/u,
    'updates are only forwarded when the audio document exists',
  );
});

test('offscreen.js handles pause/resume/update and cleans up both engines on stop', () => {
  const source = read('offscreen.js');

  for (const key of ['PAUSE', 'RESUME', 'UPDATE']) {
    assert.match(
      source,
      new RegExp(`case\\s+PLAYBACK_MSG\\.${key}\\s*:`, 'u'),
      `offscreen.js must handle PLAYBACK_MSG.${key}`,
    );
  }

  assert.match(
    source,
    /import\s*\{[^}]*\bSystemSpeaker\b[^}]*\}\s*from\s*['"]\.\/lib\/playback\.js['"]/u,
    'offscreen.js must import SystemSpeaker from lib/playback.js',
  );
  assert.match(source, /new\s+PlaybackController\s*\(/u, 'offscreen.js must own a PlaybackController');
  assert.match(source, /new\s+SystemSpeaker\s*\(/u, 'offscreen.js must use SystemSpeaker for the OS voice');

  // Native pause/resume freezes the AudioContext (directly or via the player's
  // own pause()/resume(), which suspend/resume the context).
  assert.match(source, /player\s*\.\s*pause\s*\(\s*\)/u, 'native pause must pause the player');
  assert.match(source, /player\s*\.\s*resume\s*\(\s*\)/u, 'native resume must resume the player');
  assert.match(
    source,
    /getAudioContext\(\)\s*\.\s*suspend\s*\(\s*\)/u,
    'native pause must suspend the AudioContext',
  );
  assert.match(source, /context\s*\.\s*resume\s*\(\s*\)/u, 'native resume must resume the AudioContext');

  // System pause/resume go through speechSynthesis.pause()/resume().
  assert.match(source, /speechSynthesis\s*\.\s*pause\s*\(\s*\)/u, 'system pause must call speechSynthesis.pause');
  assert.match(
    source,
    /speechSynthesis\s*\.\s*resume\s*\(\s*\)/u,
    'system resume must call speechSynthesis.resume',
  );

  // Playback state events.
  assert.match(source, /function\s+emitPlayback\s*\(/u, 'offscreen.js must define emitPlayback()');
  assert.match(source, /emit\(\s*'playback'/u, "offscreen.js must emit 'playback' events");
  const handlers = source.slice(
    source.indexOf('function handlePause'),
    source.indexOf('function cancelActive'),
  );
  assert.ok(handlers.length > 0, 'offscreen.js must define handlePause/handleResume/handleUpdate');
  assert.ok(
    (handlers.match(/emitPlayback\s*\(/gu) || []).length >= 3,
    'pause, resume and update must each emit a playback state event',
  );
  assert.match(handlers, /active\.rate\s*=\s*rate/u, 'live rate updates must be stored on the active read');
  assert.match(
    handlers,
    /active\.speaker\.update\(\s*\{\s*rate\s*,\s*voiceName\s*\}\s*\)/u,
    'the OS speaker must receive the live rate/voice for the next utterance',
  );

  // Stop cleanup: both engines plus the state machine.
  const cleanup = source.slice(source.indexOf('function cancelActive'), source.indexOf('function newPlayer'));
  assert.ok(cleanup.length > 0, 'cancelActive() must sit between the control handlers and newPlayer()');
  assert.match(cleanup, /active\.speaker\.stop\s*\(\s*\)/u, 'stop must stop the OS speaker');
  assert.match(cleanup, /player\.stop\s*\(\s*\)/u, 'stop must stop the native player');
  assert.match(cleanup, /speechSynthesis\s*\.\s*cancel\s*\(\s*\)/u, 'stop must cancel pending speech');
  assert.match(cleanup, /playback\.stop\s*\(\s*\)/u, 'stop must reset the playback state machine');

  // Status replies expose the live playback state alongside the engine.
  const status = source.slice(source.indexOf('async function handleStatus'), source.indexOf('// Wiring'));
  assert.ok(status.length > 0, 'offscreen.js must define handleStatus()');
  assert.match(
    status,
    /active:\s*state\.active\s*\?[\s\S]{0,240}?state:\s*playback\.state/u,
    'active status must include the playback state',
  );
});

test('popup shows playback state, syncs the rate slider and handles playback events', () => {
  const html = read('popup.html');
  assert.match(html, /id=["']playbackStatus["']/u, 'popup.html must have #playbackStatus');
  assert.match(html, /id=["']playbackDot["']/u, 'popup.html must have #playbackDot');

  const source = read('popup.js');
  assert.match(source, /\$\(\s*'playbackStatus'\s*\)/u, 'popup.js must bind #playbackStatus');
  assert.match(source, /\$\(\s*'playbackDot'\s*\)/u, 'popup.js must bind #playbackDot');

  // Live rate sync when settings change while the popup is open.
  const storageAt = source.indexOf('chrome.storage.onChanged.addListener');
  assert.ok(storageAt >= 0, 'popup.js must listen to chrome.storage.onChanged');
  const listener = source.slice(storageAt);
  assert.match(
    listener,
    /clampRate\s*\(\s*changes\.rate\.newValue\s*\)/u,
    'the synced rate must be clamped by lib/constants.js',
  );
  assert.match(
    listener,
    /changes\.rate[\s\S]{0,400}rateSlider\.value\s*=\s*rate/u,
    'storage rate changes must update the slider',
  );

  // Playback events drive the status line; terminal events reset it.
  assert.match(source, /message\.type\s*===\s*'playback'/u, 'popup.js must handle playback events');
  assert.match(
    source,
    /message\.type\s*===\s*'stopped'\s*\|\|\s*message\.type\s*===\s*'ended'\s*\|\|\s*message\.type\s*===\s*'error'/u,
    'popup.js must handle stopped/ended/error events',
  );
  assert.match(source, /Tạm dừng/u, 'popup.js must render the paused state');
  assert.match(source, /setPlayback\(\s*'idle'\s*\)/u, 'terminal events must reset the playback indicator');
});

test('README documents pause/resume and live rate/voice behavior per engine', () => {
  const doc = read('README.md');

  assert.match(doc, /Tạm dừng/u, 'README must document the pause control');
  assert.match(doc, /Tiếp tục/u, 'README must document the resume control');
  assert.match(doc, /suspend\s+`?AudioContext`?/u, 'native pause must be documented as AudioContext suspend');
  assert.match(doc, /resume\s+`?AudioContext`?/u, 'native resume must be documented as AudioContext resume');
  assert.match(doc, /speechSynthesis\.pause\(\)/u, 'system pause must be documented as speechSynthesis.pause()');
  assert.match(doc, /speechSynthesis\.resume\(\)/u, 'system resume must be documented as speechSynthesis.resume()');
  assert.match(doc, /tts\/update/u, 'the live update message must be documented');
  assert.match(doc, /câu\/frame kế tiếp/u, 'native rate changes must apply to the next sentence/frame');
  assert.match(doc, /utterance\/câu kế tiếp/u, 'system rate/voice changes must apply to the next utterance');
  assert.match(doc, /lần đọc kế tiếp/u, 'native voice changes must apply to the next read');
  assert.match(
    doc,
    /Watchdog[^\n]*không chạy khi tạm dừng/iu,
    'README must document that the watchdog does not run while paused',
  );
});
