// Tests for TEXT2SPEAK-20: options page (options.html + options.js), its
// manifest registration, the shared settings contract wiring and README docs.
//
// Static pins for the manifest, controls, persistence and import/export/reset
// wiring, plus pure-function extraction checks for formatCacheBytes and
// hostVersionNotice. No browser and no network.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CACHE_MSG,
  ENGINES,
  EXPECTED_HOST_VERSION,
  MSG,
  PAUSE_DEFAULTS,
  TARGET,
} from '../lib/constants.js';
import {
  SETTINGS_EXPORT_FILENAME,
  SETTINGS_KEYS,
  SETTINGS_SCHEMA,
  SETTINGS_SCHEMA_VERSION,
} from '../lib/settings.js';

const read = (relative) => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');
const exists = (relative) => {
  try {
    readFileSync(new URL(`../${relative}`, import.meta.url));
    return true;
  } catch {
    return false;
  }
};

function extractFunctionSource(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `expected to find "${signature}"`);
  let open = -1;
  let paren = 0;
  let quote = null;
  for (let i = start; i < source.length; i += 1) {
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
    if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '{' && paren === 0) {
      open = i;
      break;
    }
  }
  assert.ok(open >= 0, `expected an opening brace after "${signature}"`);

  let depth = 0;
  quote = null;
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

const OPTION_IDS = [
  'enableToggle',
  'engineSelect',
  'voiceSelect',
  'systemVoiceSelect',
  'rate',
  'val',
  'preloadToggle',
  'normalizeSpeechToggle',
  'cleanTextToggle',
  'cleanAbbreviationsToggle',
  'popupFontSize',
  'valPopupFontSize',
  'popupTheme',
  'commaPause',
  'valComma',
  'sentencePause',
  'valSentence',
  'newlinePause',
  'valNewline',
  'smoothCommaToggle',
  'dictionaryFind',
  'dictionaryReplace',
  'dictionaryMode',
  'dictionaryWholeWord',
  'dictionaryCaseSensitive',
  'dictionarySaveRule',
  'dictionaryCancelEdit',
  'dictionaryReset',
  'dictionaryList',
  'dictionaryStatus',
  'settingsJson',
  'exportSettingsButton',
  'copySettingsButton',
  'importSettingsButton',
  'resetSettingsButton',
  'importSettingsFile',
  'importExportStatus',
  'cacheSize',
  'refreshCacheButton',
  'clearAudioCache',
  'cacheStatus',
  'hostWarning',
  'hostWarningDetail',
  'hostDot',
  'hostStatus',
  'engineDetail',
  'hostInfo',
  'hostVersion',
];

// ---------------------------------------------------------------------------
// manifest
// ---------------------------------------------------------------------------

test('manifest.json: options_ui opens options.html in a tab, keeps popup action and permissions', () => {
  const manifest = JSON.parse(read('manifest.json'));

  assert.ok(manifest.options_ui && typeof manifest.options_ui === 'object', 'manifest must declare options_ui');
  assert.equal(manifest.options_ui.page, 'options.html');
  assert.equal(manifest.options_ui.open_in_tab, true, 'options page must open in a full tab');
  assert.deepEqual(Object.keys(manifest.options_ui).sort(), ['open_in_tab', 'page']);
  assert.ok(!/^(?:https?:)?\/\//iu.test(manifest.options_ui.page), 'options_ui.page must be local');
  assert.ok(exists('options.html'), 'options.html must exist');
  assert.ok(exists('options.js'), 'options.js must exist');
  assert.ok(read('options.html').length > 0, 'options.html must not be empty');
  assert.ok(read('options.js').length > 0, 'options.js must not be empty');

  assert.equal(manifest.action?.default_popup, 'popup.html', 'the popup action must remain');
  assert.ok(exists('popup.html'));

  assert.deepEqual(
    [...manifest.permissions].sort(),
    ['clipboardRead', 'contextMenus', 'downloads', 'nativeMessaging', 'offscreen', 'storage'],
    'options page must not add any permission',
  );
  assert.ok(!manifest.permissions.includes('tabs'), 'the popup fallback uses chrome.tabs.create without the tabs permission');
});

// ---------------------------------------------------------------------------
// options.html
// ---------------------------------------------------------------------------

test('options.html: local module script, no inline/remote code, all controls and Vietnamese labels', () => {
  const html = read('options.html');

  const scripts = [...html.matchAll(/<script\b([^>]*)>/giu)].map((match) => match[1]);
  assert.equal(scripts.length, 1, 'options.html loads exactly one script');
  assert.match(scripts[0], /\bsrc\s*=\s*["']options\.js["']/u);
  assert.match(scripts[0], /\btype\s*=\s*["']module["']/u, 'options.js is an ES module');
  assert.doesNotMatch(
    html,
    /<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?[^\s<][\s\S]*?<\/script>/iu,
    'options.html must not contain inline scripts',
  );
  assert.doesNotMatch(html, /https?:\/\//u, 'options.html must not reference remote resources');
  assert.doesNotMatch(html, /\b(?:src|href)\s*=\s*["']\/\//iu, 'options.html must not use protocol-relative URLs');

  for (const id of OPTION_IDS) {
    assert.match(html, new RegExp(`id=["']${id}["']`, 'u'), `options.html must contain #${id}`);
  }
  // engineHint is looked up by options.js; pin it with the rest of the UI.
  assert.match(html, /id=["']engineHint["']/u);

  // Vietnamese copy for the settings, dictionary, import/export and cache cards.
  assert.match(html, /<html lang=["']vi["']>/u);
  for (const copy of [
    'Cài đặt',
    'Đọc &amp; giọng đọc',
    'Ngắt nghỉ',
    'Từ điển phát âm',
    'Xuất / nhập cấu hình JSON',
    'Xuất JSON',
    'Nhập từ JSON',
    'Khôi phục mặc định',
    'Cache audio',
    'Host cũ — cần cập nhật',
    'Xóa cache audio',
  ]) {
    assert.ok(html.includes(copy), `options.html must show the Vietnamese label "${copy}"`);
  }

  // Engine options match the shared ENGINES list.
  const engineSelect = html.match(/<select[^>]*id=["']engineSelect["'][^>]*>([\s\S]*?)<\/select>/u);
  assert.ok(engineSelect, 'options.html must have #engineSelect');
  const engineOptions = [...engineSelect[1].matchAll(/<option\s+value=["']([^"']+)["']/gu)].map(
    (match) => match[1],
  );
  assert.deepEqual(engineOptions, ENGINES, 'options.html must offer exactly auto|native|system');

  // Rate + pause sliders mirror the shared clamp boundaries.
  const rateSlider = html.match(/<input[^>]*id=["']rate["'][^>]*>/u)?.[0];
  assert.ok(rateSlider, 'options.html must have the rate slider');
  assert.match(rateSlider, /min=["']0\.5["']/u);
  assert.match(rateSlider, /max=["']2["']/u);
  for (const [key, id] of [
    ['commaPauseMs', 'commaPause'],
    ['sentencePauseMs', 'sentencePause'],
    ['newlinePauseMs', 'newlinePause'],
  ]) {
    const slider = html.match(new RegExp(`<input[^>]*id=["']${id}["'][^>]*>`, 'u'))?.[0];
    assert.ok(slider, `options.html must have #${id}`);
    // The pause bounds are pinned by lib/constants.js PAUSE_LIMITS; the
    // default values are the historical host defaults.
    assert.match(
      html,
      new RegExp(`id=["']${id}["'][^>]*value=["']${PAUSE_DEFAULTS[key]}["']`, 'u'),
      `#${id} slider must default to ${PAUSE_DEFAULTS[key]} ms`,
    );
  }
});

// ---------------------------------------------------------------------------
// options.js: imports + DOM ids
// ---------------------------------------------------------------------------

test('options.js: imports the shared modules and every $() lookup exists in options.html', () => {
  const js = read('options.js');
  const html = read('options.html');

  const settingsImport = js.match(/import\s*\{([\s\S]*?)\}\s*from\s*['"]\.\/lib\/settings\.js['"]/u);
  assert.ok(settingsImport, 'options.js must import lib/settings.js');
  for (const name of [
    'SETTINGS_EXPORT_FILENAME',
    'SETTINGS_KEYS',
    'importSettings',
    'resetSettings',
    'serializeSettingsExport',
    'settingsFromStorage',
  ]) {
    assert.match(settingsImport[1], new RegExp(`\\b${name}\\b`, 'u'), `options.js must import ${name}`);
  }

  const constantsImport = js.match(/import\s*\{([\s\S]*?)\}\s*from\s*['"]\.\/lib\/constants\.js['"]/u);
  assert.ok(constantsImport, 'options.js must import lib/constants.js');
  for (const name of [
    'CACHE_MSG',
    'EXPECTED_HOST_VERSION',
    'MSG',
    'PAUSE_DEFAULTS',
    'TARGET',
    'clampPause',
    'clampRate',
    'evaluateHostVersion',
  ]) {
    assert.match(constantsImport[1], new RegExp(`\\b${name}\\b`, 'u'), `options.js must import ${name}`);
  }

  const rulesImport = js.match(/import\s*\{([\s\S]*?)\}\s*from\s*['"]\.\/lib\/speech-rules\.js['"]/u);
  assert.ok(rulesImport, 'options.js must import lib/speech-rules.js');
  for (const name of ['addSpeechRule', 'normalizeSpeechDictionary', 'removeSpeechRule', 'updateSpeechRule']) {
    assert.match(rulesImport[1], new RegExp(`\\b${name}\\b`, 'u'), `options.js must import ${name}`);
  }

  const lookups = [...js.matchAll(/\$\(\s*['"]([^'"]+)['"]\s*\)/gu)].map((match) => match[1]);
  assert.ok(lookups.length >= 40, 'options.js must look up the full options control set');
  for (const id of lookups) {
    assert.match(
      html,
      new RegExp(`id=["']${id}["']`, 'u'),
      `options.js looks up #${id} but options.html has no such element`,
    );
  }
  const lookedUp = new Set(lookups);
  for (const id of OPTION_IDS) {
    assert.ok(lookedUp.has(id), `options.js must look up the documented control #${id}`);
  }
});

// ---------------------------------------------------------------------------
// options.js: persistence + settings contract
// ---------------------------------------------------------------------------

test('options.js persists every SETTINGS_KEYS key through chrome.storage.sync.set', () => {
  const js = read('options.js');

  assert.deepEqual([...SETTINGS_KEYS], [
    'isEnabled',
    'engine',
    'voiceId',
    'rate',
    'systemVoiceName',
    'preload',
    'normalizeSpeech',
    'cleanText',
    'cleanAbbreviations',
    'speechDictionary',
    'popupFontSize',
    'popupTheme',
    'commaPauseMs',
    'sentencePauseMs',
    'newlinePauseMs',
    'smoothComma',
  ]);

  for (const key of SETTINGS_KEYS) {
    assert.match(
      js,
      new RegExp(`chrome\\.storage\\.sync\\.set\\(\\s*\\{[^}]*\\b${key}\\b`, 'u'),
      `options.js must persist ${key} through chrome.storage.sync.set({ ... })`,
    );
  }

  // Whole-settings writes are used by import and reset-all.
  assert.match(js, /chrome\.storage\.sync\.set\(\s*settings\s*\)/u);
  assert.match(js, /chrome\.storage\.sync\.get\(\s*DEFAULTS\s*\)/u);
  assert.match(js, /chrome\.storage\.sync\.get\(\s*PAUSE_DEFAULTS\s*\)/u);
});

test('options.js: dictionary add/edit/delete/reset is wired to lib/speech-rules.js CRUD', () => {
  const js = read('options.js');

  for (const fn of ['addSpeechRule', 'updateSpeechRule', 'removeSpeechRule', 'normalizeSpeechDictionary']) {
    assert.match(js, new RegExp(`\\b${fn}\\(`, 'u'), `options.js must call ${fn}()`);
  }

  const saveBody = extractFunctionSource(js, 'function saveDictionaryRule() {');
  assert.match(saveBody, /updateSpeechRule\(/u, 'editing must replace the existing rule');
  assert.match(saveBody, /addSpeechRule\(/u, 'creating must append a rule');
  assert.match(saveBody, /const wasEditing = editingDictionaryIndex >= 0/u);
  assert.match(saveBody, /persistDictionary\(\s*result\.rules\s*\)/u);

  const deleteBody = extractFunctionSource(js, 'function deleteDictionaryRule(index) {');
  assert.match(deleteBody, /removeSpeechRule\(/u);
  assert.match(deleteBody, /persistDictionary\(\s*result\.rules\s*\)/u);

  const resetBody = extractFunctionSource(js, 'function resetDictionary() {');
  assert.match(resetBody, /persistDictionary\(\s*DEFAULTS\.speechDictionary\s*\)/u);

  const persistBody = extractFunctionSource(js, 'function persistDictionary(rules) {');
  assert.match(persistBody, /normalizeSpeechDictionary\(rules\)/u);
  assert.match(persistBody, /chrome\.storage\.sync\.set\(\s*\{\s*speechDictionary:/u);
  assert.match(persistBody, /renderDictionary\(\s*\)/u);

  assert.match(js, /dictionarySaveRule\.addEventListener\(\s*'click'\s*,[\s\S]{0,80}?saveDictionaryRule\(\)/u);
  assert.match(js, /dictionaryReset\.addEventListener\(\s*'click'\s*,[\s\S]{0,80}?resetDictionary\(\)/u);
  assert.match(js, /dictionaryCancelEdit\.addEventListener\(\s*'click'\s*,/u);
  assert.match(
    js,
    /dictionaryMode\.addEventListener\(\s*'change'\s*,[\s\S]{0,160}?dictionaryWholeWord\.disabled\s*=\s*dictionaryMode\.value\s*===\s*'regex'/u,
  );
});

test('options.js: export downloads versioned JSON, import validates + persists, reset writes defaults', () => {
  const js = read('options.js');
  const html = read('options.html');

  const fileInput = html.match(/<input\b[^>]*id=["']importSettingsFile["'][^>]*>/u)?.[0];
  assert.ok(fileInput, 'options.html must have #importSettingsFile');
  assert.match(fileInput, /type=["']file["']/u, 'importSettingsFile must be a file input');
  assert.match(fileInput, /accept=["'][^"']*\.json[^"']*["']/u, 'file input must accept .json files');

  assert.match(js, /importSettingsFile\.addEventListener\(\s*'change'\s*,/u);
  const importFileBody = extractFunctionSource(js, 'async function importSettingsFromFile(file) {');
  assert.match(importFileBody, /importSettingsFromText\(\)/u);
  assert.match(importFileBody, /file\.text\(\)|FileReader/u, 'file import must read the .json text');
  assert.match(importFileBody, /settingsJson\.value\s*=\s*text/u);

  const importTextBody = extractFunctionSource(js, 'async function importSettingsFromText() {');
  assert.match(importTextBody, /importSettings\(\s*settingsJson\.value\s*\)/u);
  assert.match(importTextBody, /result\.ok/u);
  assert.match(importTextBody, /settingsFromStorage\(\s*result\.settings\s*\)/u);
  assert.match(importTextBody, /chrome\.storage\.sync\.set\(\s*settings\s*\)/u, 'import must persist settings');
  assert.match(importTextBody, /renderAllSettings\(\)/u);
  assert.match(importTextBody, /serializeSettingsExport\(\s*settings\s*\)/u);

  const downloadBody = extractFunctionSource(js, 'function downloadSettingsFile(text) {');
  assert.match(downloadBody, /new Blob\(\s*\[text\]\s*,\s*\{\s*type:\s*'application\/json'\s*\}\s*\)/u);
  assert.match(downloadBody, /URL\.createObjectURL\(\s*blob\s*\)/u);
  assert.match(downloadBody, /anchor\.download\s*=\s*SETTINGS_EXPORT_FILENAME/u);
  assert.match(downloadBody, /anchor\.click\(\)/u);
  assert.equal(SETTINGS_EXPORT_FILENAME, 'read-aloud-lite-settings.json');

  const exportBody = extractFunctionSource(js, 'function exportSettingsToFile() {');
  assert.match(exportBody, /serializeSettingsExport\(\s*settings\s*\)/u);
  assert.match(exportBody, /downloadSettingsFile\(\s*text\s*\)/u);
  assert.match(exportBody, /settingsJson\.value\s*=\s*text/u);

  const copyBody = extractFunctionSource(js, 'async function copySettingsToClipboard() {');
  assert.match(copyBody, /serializeSettingsExport\(\s*settings\s*\)/u);
  assert.match(copyBody, /clipboard\.writeText|execCommand\(\s*'copy'\s*\)/u);

  const resetBody = extractFunctionSource(js, 'async function resetAllSettings() {');
  assert.match(resetBody, /settings\s*=\s*resetSettings\(\)/u);
  assert.match(resetBody, /chrome\.storage\.sync\.set\(\s*settings\s*\)/u, 'reset must persist defaults');
  assert.match(resetBody, /renderAllSettings\(\)/u);
  assert.match(resetBody, /serializeSettingsExport\(\s*settings\s*\)/u);

  for (const [button, fn] of [
    ['exportSettingsButton', 'exportSettingsToFile'],
    ['copySettingsButton', 'copySettingsToClipboard'],
    ['importSettingsButton', 'importSettingsFromText'],
    ['resetSettingsButton', 'resetAllSettings'],
  ]) {
    assert.match(
      js,
      new RegExp(`${button}\\.addEventListener\\(\\s*'click'\\s*,[\\s\\S]{0,120}?${fn}\\(`, 'u'),
      `${button} must call ${fn}()`,
    );
  }

  // The page text documents the same schema/version it writes.
  assert.ok(html.includes(SETTINGS_SCHEMA), 'options.html must document the export schema');
  assert.ok(html.includes(String(SETTINGS_SCHEMA_VERSION)), 'options.html must document the export version');
});

// ---------------------------------------------------------------------------
// options.js: cache, host status, listeners, privacy
// ---------------------------------------------------------------------------

test('options.js: cache card, host version status and storage/runtime sync wiring', () => {
  const js = read('options.js');
  const html = read('options.html');

  const refreshBody = extractFunctionSource(js, 'async function refreshCacheInfo() {');
  assert.match(refreshBody, /send\(\s*\{\s*type:\s*CACHE_MSG\.STATS\s*\}\s*\)/u);
  assert.match(refreshBody, /renderCacheInfo\(\s*response\s*\)/u);

  const clearBody = extractFunctionSource(js, 'async function clearAudioCache() {');
  assert.match(clearBody, /send\(\s*\{\s*type:\s*CACHE_MSG\.CLEAR\s*\}\s*\)/u);
  assert.match(clearBody, /clearAudioCacheButton\.disabled\s*=\s*true/u);
  assert.match(clearBody, /refreshCacheInfo\(\s*\)/u);
  assert.match(clearBody, /clearAudioCacheButton\.disabled\s*=\s*false/u);

  assert.match(js, /refreshCacheButton\.addEventListener\(\s*'click'\s*,[\s\S]{0,120}?refreshCacheInfo\(\)/u);
  assert.match(js, /clearAudioCacheButton\.addEventListener\(\s*'click'\s*,[\s\S]{0,120}?clearAudioCache\(\)/u);

  // Host status + version check.
  assert.match(js, /evaluateHostVersion\(/u, 'options.js must evaluate the host version');
  assert.match(js, /Host cũ — cần cập nhật/u, 'options.js must warn about an outdated host');
  assert.match(html, /Host cũ — cần cập nhật/u, 'options.html must show the outdated-host badge');
  const hostAt = js.indexOf('chrome.runtime.onMessage.addListener');
  assert.ok(hostAt >= 0, 'options.js must listen to runtime UI messages');
  const messageBlock = js.slice(hostAt);
  assert.match(messageBlock, /message\.target\s*!==\s*TARGET\.UI/u);
  for (const type of ['host', 'voices', 'engine']) {
    assert.match(messageBlock, new RegExp(`message\\.type === '${type}'`, 'u'), `options.js must handle '${type}' messages`);
  }

  // storage.onChanged keeps the page in sync with popup/other options tabs.
  const syncAt = js.indexOf('chrome.storage.onChanged.addListener');
  assert.ok(syncAt >= 0, 'options.js must listen to chrome.storage.onChanged');
  const syncBlock = js.slice(syncAt, hostAt);
  assert.match(syncBlock, /area\s*!==\s*'sync'/u);
  assert.match(syncBlock, /SETTINGS_KEYS\.some/u);
  assert.match(syncBlock, /loadSettings\(\)/u);

  // Cache requests are routed through background (the worker owns the port).
  assert.equal(CACHE_MSG.STATS, 'tts/cache/stats');
  assert.equal(CACHE_MSG.CLEAR, 'tts/cache/clear');
  assert.equal(MSG.STATUS, 'tts/status');
  assert.equal(MSG.VOICES, 'tts/voices');
  assert.equal(TARGET.BACKGROUND, 'background');
  assert.ok(EXPECTED_HOST_VERSION.length > 0);

  // Privacy / offline: no logging, no network calls.
  assert.doesNotMatch(js, /\bconsole\s*\./u, 'options.js must not log (no console.* calls)');
  assert.doesNotMatch(js, /\bfetch\s*\(|XMLHttpRequest|sendBeacon/u, 'options.js must not use the network');
});

test('options.js formatCacheBytes: pure formatter matches the popup helper', () => {
  const js = read('options.js');
  const formatCacheBytes = new Function(
    `${extractFunctionSource(js, 'function formatCacheBytes(bytes) {')}\nreturn formatCacheBytes;`,
  )();

  assert.equal(formatCacheBytes(0), '0 MB');
  assert.equal(formatCacheBytes(-5), '0 MB');
  assert.equal(formatCacheBytes(null), '0 MB');
  assert.equal(formatCacheBytes(NaN), '0 MB');
  assert.equal(formatCacheBytes(undefined), '0 MB');
  assert.equal(formatCacheBytes(2 * 1024 * 1024), '2.00 MB');
  assert.equal(formatCacheBytes(10 * 1024 * 1024), '10.0 MB');
  assert.equal(formatCacheBytes(256 * 1024 * 1024), '256.0 MB');

  const popupJs = read('popup.js');
  const popupFormatter = new Function(
    `${extractFunctionSource(popupJs, 'function formatCacheBytes(bytes) {')}\nreturn formatCacheBytes;`,
  )();
  for (const sample of [0, 1024, 2 * 1024 * 1024, 256 * 1024 * 1024]) {
    assert.equal(formatCacheBytes(sample), popupFormatter(sample), 'options and popup must format cache bytes identically');
  }
});

test('options.js hostVersionNotice: missing/invalid/outdated messages explain the fix', () => {
  const js = read('options.js');
  const labelSource = extractFunctionSource(js, 'function hostVersionLabel() {');
  const noticeSource = extractFunctionSource(js, 'function hostVersionNotice() {');

  const makeNotice = (hostState) => {
    const hostVersionLabel = new Function('hostState', `${labelSource}\nreturn hostVersionLabel;`)(hostState);
    const notice = new Function(
      'hostState',
      'hostVersionLabel',
      'EXPECTED_HOST_VERSION',
      `${noticeSource}\nreturn hostVersionNotice;`,
    )(hostState, hostVersionLabel, EXPECTED_HOST_VERSION);
    return notice();
  };

  const outdated = makeNotice({
    hostVersion: '1.0.0',
    hostBuild: 'b7',
    hostVersionStatus: 'outdated',
    expectedHostVersion: '1.1.0',
  });
  assert.match(outdated, /^Host cũ — cần cập nhật: host v1\.0\.0 \(build b7\), cần ≥ 1\.1\.0\./u);
  assert.match(outdated, /update-host\.ps1/u);

  const missing = makeNotice({
    hostVersion: null,
    hostVersionStatus: 'missing',
    expectedHostVersion: '1.1.0',
  });
  assert.match(missing, /^Host cũ — cần cập nhật: host không báo phiên bản, cần ≥ 1\.1\.0\./u);
  assert.match(missing, /update-host\.ps1/u);

  const invalid = makeNotice({
    hostVersion: 'abc',
    hostVersionStatus: 'invalid',
    expectedHostVersion: undefined,
  });
  assert.match(invalid, /^Host cũ — cần cập nhật: phiên bản host "abc" không hợp lệ/u);
  assert.match(invalid, new RegExp(`cần ≥ ${EXPECTED_HOST_VERSION.replace(/\./gu, '\\.')}`, 'u'));
});

// ---------------------------------------------------------------------------
// README docs
// ---------------------------------------------------------------------------

test('README documents the options page, versioned import/export and legacy migration', () => {
  const doc = read('README.md');

  assert.match(doc, /## Options page, import\/export cấu hình & nghe thử nhanh \(TEXT2SPEAK-20\)/u);
  for (const token of ['options.html', 'options.js', 'lib/settings.js']) {
    assert.ok(doc.includes(token), `README must mention ${token}`);
  }
  assert.match(doc, /lib\/settings\.js\s+Hợp đồng settings/u);
  assert.match(doc, /options\.html\/\.js\s+Trang Cài đặt/u);

  assert.match(doc, /options_ui\.page\s*=\s*"options\.html"/u);
  assert.match(doc, /open_in_tab:\s*true/u);
  assert.match(doc, /Mở cài đặt/u);
  assert.match(doc, /openOptionsPage/u);

  assert.match(doc, /read-aloud-lite\/settings/u);
  assert.match(doc, /SETTINGS_SCHEMA_VERSION\s*=\s*1/u);
  assert.match(doc, /version:\s*1/u);
  assert.match(doc, /read-aloud-lite-settings\.json/u);
  assert.match(doc, /serializeSettingsExport\(\)/u);
  assert.match(doc, /parseSettingsImport\(\)/u);
  assert.match(doc, /resetSettings\(\)|settingsDefaults\(\)/u);
  assert.match(doc, /được merge với defaults/u);

  assert.match(doc, /migrateStoredSettings\(\)/u);
  assert.match(doc, /settingsFromStorage\(\)/u);
  assert.match(doc, /engine:\s*'neural'`?\s*→\s*`?native/u);
  assert.match(doc, /giọng Piper cũ → giọng VieNeu mặc định/iu);
  assert.match(doc, /Dán text để nghe thử/u);
});
