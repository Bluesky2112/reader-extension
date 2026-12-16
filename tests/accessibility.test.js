// Tests for TEXT2SPEAK-21: click-to-read a paragraph while page reading is
// active, read from the caret/selection ("đọc từ con trỏ"), and popup/options
// font size + light/dark/auto theme settings.
//
// - lib/constants.js + lib/settings.js: popupFontSize/popupTheme defaults,
//   clamp/validate/import/export/migrate and resolvePopupTheme().
// - content.js `[article-helpers]` block is extracted and executed, then
//   pinned against lib/article.js (cursor/click segment resolution).
// - CSS/popup/options/README static pins, including text contrast >= 4.5:1.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DEFAULTS,
  POPUP_FONT_LIMITS,
  POPUP_THEMES,
  clampPopupFontSize,
  popupThemeOrDefault,
  resolvePopupTheme,
} from '../lib/constants.js';
import {
  SETTINGS_KEYS,
  migrateStoredSettings,
  parseSettingsImport,
  serializeSettingsExport,
  settingsDefaults,
  settingsFromStorage,
  validateSettingValue,
} from '../lib/settings.js';
import {
  caretPositionAtPoint,
  findSegmentIndexForNode,
  findSegmentIndexForPosition,
  resolveCursorSegmentIndex,
  selectionStartPosition,
} from '../lib/article.js';

const read = (relative) => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');

// ---------------------------------------------------------------------------
// 1. settings: popupFontSize + popupTheme
// ---------------------------------------------------------------------------

test('popup appearance defaults/bounds: font 14px clamped 12..20, theme auto', () => {
  assert.equal(DEFAULTS.popupFontSize, 14);
  assert.equal(DEFAULTS.popupTheme, 'auto');
  assert.deepEqual(POPUP_FONT_LIMITS, { min: 12, max: 20, step: 1 });
  assert.deepEqual([...POPUP_THEMES], ['light', 'dark', 'auto']);
  assert.ok(SETTINGS_KEYS.includes('popupFontSize'));
  assert.ok(SETTINGS_KEYS.includes('popupTheme'));
  const defaults = settingsDefaults();
  assert.equal(defaults.popupFontSize, 14);
  assert.equal(defaults.popupTheme, 'auto');
});

test('clampPopupFontSize: clamps 12..20, rounds, rejects invalid input to 14', () => {
  assert.equal(clampPopupFontSize(12), 12);
  assert.equal(clampPopupFontSize(20), 20);
  assert.equal(clampPopupFontSize(14), 14);
  assert.equal(clampPopupFontSize(9), 12);
  assert.equal(clampPopupFontSize(99), 20);
  assert.equal(clampPopupFontSize(15.6), 16);
  assert.equal(clampPopupFontSize('18'), 18);
  assert.equal(clampPopupFontSize(' 16 '), 16);
  for (const bad of [null, undefined, '', '   ', 'abc', NaN, Infinity, -Infinity, true, false, [], {}]) {
    assert.equal(clampPopupFontSize(bad), 14, `invalid font size ${String(bad)} falls back to 14`);
  }
});

test('resolvePopupTheme: explicit light/dark wins, auto follows prefers-color-scheme', () => {
  assert.equal(popupThemeOrDefault('light'), 'light');
  assert.equal(popupThemeOrDefault('dark'), 'dark');
  assert.equal(popupThemeOrDefault('auto'), 'auto');
  assert.equal(popupThemeOrDefault('sepia'), 'auto');
  assert.equal(popupThemeOrDefault(undefined), 'auto');
  assert.equal(resolvePopupTheme('light', true), 'light');
  assert.equal(resolvePopupTheme('dark', false), 'dark');
  assert.equal(resolvePopupTheme('auto', false), 'light');
  assert.equal(resolvePopupTheme('auto', true), 'dark');
  assert.equal(resolvePopupTheme(undefined, true), 'dark');
  assert.equal(resolvePopupTheme('bogus', false), 'light');
  assert.equal(resolvePopupTheme('auto'), 'light');
});

test('settings validation: popupFontSize/popupTheme strict values, import/export round-trip', () => {
  assert.deepEqual(validateSettingValue('popupFontSize', 12), { ok: true, value: 12 });
  assert.deepEqual(validateSettingValue('popupFontSize', 20), { ok: true, value: 20 });
  for (const bad of [11, 21, 15.5, '16', null, true, NaN]) {
    assert.equal(validateSettingValue('popupFontSize', bad).ok, false, `font size ${String(bad)} rejected`);
  }
  for (const theme of ['light', 'dark', 'auto']) {
    assert.deepEqual(validateSettingValue('popupTheme', theme), { ok: true, value: theme });
  }
  for (const bad of ['sepia', '', null, true, 1]) {
    assert.equal(validateSettingValue('popupTheme', bad).ok, false, `theme ${String(bad)} rejected`);
  }

  const payload = JSON.parse(serializeSettingsExport({ ...settingsDefaults(), popupFontSize: 18, popupTheme: 'dark' }));
  assert.equal(payload.settings.popupFontSize, 18);
  assert.equal(payload.settings.popupTheme, 'dark');
  const imported = parseSettingsImport(JSON.stringify(payload));
  assert.equal(imported.ok, true);
  assert.equal(imported.settings.popupFontSize, 18);
  assert.equal(imported.settings.popupTheme, 'dark');

  // Missing keys merge over defaults (legacy export without the new keys).
  const legacy = { schema: payload.schema, version: payload.version, settings: { rate: 1.2 } };
  const merged = parseSettingsImport(legacy);
  assert.equal(merged.ok, true);
  assert.equal(merged.settings.popupFontSize, 14);
  assert.equal(merged.settings.popupTheme, 'auto');

  for (const badSettings of [
    { popupFontSize: 25 },
    { popupFontSize: 13.5 },
    { popupFontSize: '15' },
    { popupTheme: 'neon' },
  ]) {
    const rejected = parseSettingsImport({ schema: payload.schema, version: payload.version, settings: badSettings });
    assert.equal(rejected.ok, false, `invalid appearance import rejected: ${JSON.stringify(badSettings)}`);
  }
});

test('settings storage: tolerant normalization + migration for popup appearance', () => {
  const clampedHigh = settingsFromStorage({ popupFontSize: 99, popupTheme: 'dark' });
  assert.equal(clampedHigh.popupFontSize, 20);
  assert.equal(clampedHigh.popupTheme, 'dark');
  const clampedLow = settingsFromStorage({ popupFontSize: '2', popupTheme: 'neon' });
  assert.equal(clampedLow.popupFontSize, 12);
  assert.equal(clampedLow.popupTheme, 'auto');
  const empty = settingsFromStorage({});
  assert.equal(empty.popupFontSize, 14);
  assert.equal(empty.popupTheme, 'auto');

  const migrated = migrateStoredSettings({ popupFontSize: 40, popupTheme: 'weird' });
  assert.equal(migrated.changed, true);
  assert.equal(migrated.patch.popupFontSize, 20);
  assert.equal(migrated.patch.popupTheme, 'auto');
  assert.equal(migrated.settings.popupFontSize, 20);
  assert.equal(migrated.settings.popupTheme, 'auto');

  const clean = migrateStoredSettings({ popupFontSize: 16, popupTheme: 'light' });
  assert.equal(clean.changed, false);
  assert.deepEqual(clean.patch, {});
});

// ---------------------------------------------------------------------------
// 2. content.js helper block + lib/article.js parity for click/cursor
// ---------------------------------------------------------------------------

const BLOCK_START = '// [article-helpers:start]';
const BLOCK_END = '// [article-helpers:end]';
const contentSource = read('content.js');
const blockStart = contentSource.indexOf(BLOCK_START);
const blockEnd = contentSource.indexOf(BLOCK_END);
assert.ok(blockStart >= 0 && blockEnd > blockStart, 'content.js must delimit its article-helpers block');
const BLOCK_SOURCE = contentSource.slice(blockStart, blockEnd);

const BLOCK_EXPORTS = [
  'findSegmentIndexForNode',
  'caretPositionAtPoint',
  'findSegmentIndexForPosition',
  'selectionStartPosition',
  'resolveCursorSegmentIndex',
];

function loadArticleBlock(options = {}) {
  const factory = new Function(
    'document',
    'globalThis',
    `${BLOCK_SOURCE}\nreturn { ${BLOCK_EXPORTS.join(', ')} };`,
  );
  return factory(options.doc || null, options.env || {});
}

function createCursorFixture() {
  const body = { nodeType: 1, parentNode: null };
  const p0 = { nodeType: 1, parentNode: body };
  const p1 = { nodeType: 1, parentNode: body };
  const text0 = { nodeType: 3, parentNode: p0 };
  const text1 = { nodeType: 3, parentNode: p1 };
  const inline = { nodeType: 1, parentNode: p1 };
  const bodyText = { nodeType: 3, parentNode: body };
  const segments = [
    { element: p0, startNode: text0, startOffset: 0, endNode: text0, endOffset: 5 },
    { element: p1, startNode: text1, startOffset: 0, endNode: text1, endOffset: 5 },
  ];
  return { body, p0, p1, text0, text1, inline, bodyText, segments };
}

test('click helper: findSegmentIndexForNode resolves text, inline children and misses outside nodes', () => {
  const { text0, text1, inline, bodyText, segments } = createCursorFixture();
  for (const [target, expected] of [
    [text0, 0],
    [text1, 1],
    [inline, 1],
    [bodyText, -1],
    [null, -1],
  ]) {
    assert.equal(findSegmentIndexForNode(segments, target), expected);
    assert.equal(loadArticleBlock().findSegmentIndexForNode(segments, target), expected);
  }
  assert.equal(findSegmentIndexForNode(null, text0), -1);
  assert.equal(findSegmentIndexForNode([], text0), -1);
});

test('cursor helper: caretPositionAtPoint supports caretRangeFromPoint and caretPositionFromPoint', () => {
  const node = { nodeType: 3 };
  const rangeDoc = {
    caretRangeFromPoint(x, y) {
      assert.equal(x, 10);
      assert.equal(y, 20);
      return { startContainer: node, startOffset: 4 };
    },
  };
  assert.deepEqual(caretPositionAtPoint(rangeDoc, 10, 20), { node, offset: 4 });
  assert.deepEqual(loadArticleBlock().caretPositionAtPoint(rangeDoc, 10, 20), { node, offset: 4 });

  const pointDoc = {
    caretPositionFromPoint(x, y) {
      assert.equal(x, 3);
      assert.equal(y, 7);
      return { offsetNode: node, offset: 2 };
    },
  };
  assert.deepEqual(caretPositionAtPoint(pointDoc, 3, 7), { node, offset: 2 });
  assert.deepEqual(loadArticleBlock().caretPositionAtPoint(pointDoc, 3, 7), { node, offset: 2 });

  assert.equal(caretPositionAtPoint(null, 1, 2), null);
  assert.equal(caretPositionAtPoint(rangeDoc, NaN, 2), null);
  assert.equal(caretPositionAtPoint({ caretRangeFromPoint() { return null; } }, 1, 2), null);
  assert.equal(
    caretPositionAtPoint({ caretRangeFromPoint() { throw new Error('unsupported'); } }, 1, 2),
    null,
  );
});

test('cursor helper: findSegmentIndexForPosition falls back to range comparison for boundary positions', () => {
  const shared = { nodeType: 3, parentNode: null };
  const p0 = { nodeType: 1 };
  const p1 = { nodeType: 1 };
  const segments = [
    { element: p0, startNode: shared, startOffset: 5, endNode: shared, endOffset: 10 },
    { element: p1, startNode: shared, startOffset: 20, endNode: shared, endOffset: 25 },
  ];
  const doc = {
    createRange() {
      return {
        _start: null,
        _end: null,
        setStart(node, offset) { this._start = { node, offset }; },
        setEnd(node, offset) { this._end = { node, offset }; },
        collapse() { this._end = { ...this._start }; },
        compareBoundaryPoints(how, other) {
          const a = how === 0 ? this._start.offset : this._end.offset;
          const b = how === 0 ? other._start.offset : other._end.offset;
          return a < b ? -1 : a > b ? 1 : 0;
        },
      };
    },
  };
  assert.equal(findSegmentIndexForPosition(segments, { node: shared, offset: 7 }, doc), 0);
  assert.equal(findSegmentIndexForPosition(segments, { node: shared, offset: 22 }, doc), 1);
  assert.equal(findSegmentIndexForPosition(segments, { node: shared, offset: 15 }, doc), -1);
  assert.equal(findSegmentIndexForPosition(segments, null, doc), -1);

  const { text1 } = createCursorFixture();
  assert.equal(
    loadArticleBlock().findSegmentIndexForPosition(segments, { node: text1, offset: 0 }, null),
    -1,
    'unknown node without document cannot be matched',
  );
});

test('selectionStartPosition reads selection range start, falls back to anchor, ignores missing selection', () => {
  const node = { nodeType: 3 };
  const winWithRange = {
    getSelection: () => ({
      rangeCount: 1,
      getRangeAt: () => ({ startContainer: node, startOffset: 3 }),
      anchorNode: { nodeType: 3 },
      anchorOffset: 9,
    }),
  };
  assert.deepEqual(selectionStartPosition(winWithRange), { node, offset: 3 });
  assert.deepEqual(loadArticleBlock().selectionStartPosition(winWithRange), { node, offset: 3 });

  const winAnchorOnly = {
    getSelection: () => ({ rangeCount: 1, anchorNode: node, anchorOffset: 1 }),
  };
  assert.deepEqual(selectionStartPosition(winAnchorOnly), { node, offset: 1 });

  assert.equal(selectionStartPosition({ getSelection: () => ({ rangeCount: 0 }) }), null);
  assert.equal(selectionStartPosition({ getSelection: () => null }), null);
  assert.equal(selectionStartPosition({ getSelection() { throw new Error('blocked'); } }), null);
  assert.equal(selectionStartPosition(null), null);
});

test('resolveCursorSegmentIndex priority: click target -> pointer caret -> selection start -> -1', () => {
  const { text0, text1, inline, bodyText, segments } = createCursorFixture();
  const block = loadArticleBlock();

  // 1. Explicit click target wins when the click is inside a paragraph.
  const docToText1 = { caretRangeFromPoint: () => ({ startContainer: text1, startOffset: 0 }) };
  const winSelectingText0 = {
    getSelection: () => ({ rangeCount: 1, getRangeAt: () => ({ startContainer: text0, startOffset: 0 }) }),
  };
  const targetInsideText0 = { doc: docToText1, win: winSelectingText0, pointer: { x: 5, y: 5 }, target: text0 };
  assert.equal(resolveCursorSegmentIndex(segments, targetInsideText0), 0);
  assert.equal(block.resolveCursorSegmentIndex(segments, targetInsideText0), 0);

  // 2. No target -> pointer caret when it lands in a segment (even if selection is elsewhere).
  const fromPointer = { doc: docToText1, win: winSelectingText0, pointer: { x: 5, y: 5 } };
  assert.equal(resolveCursorSegmentIndex(segments, fromPointer), 1);
  assert.equal(block.resolveCursorSegmentIndex(segments, fromPointer), 1);

  // 2b. Target outside the article -> pointer caret fallback still resolves.
  const docOutside = { caretRangeFromPoint: () => ({ startContainer: bodyText, startOffset: 0 }) };
  const targetOutside = { doc: docToText1, win: winSelectingText0, pointer: { x: 5, y: 5 }, target: bodyText };
  assert.equal(resolveCursorSegmentIndex(segments, targetOutside), 1);
  assert.equal(block.resolveCursorSegmentIndex(segments, targetOutside), 1);

  // 3. Pointer outside content / absent -> selection start (caret/selection fallback).
  const fromSelection = { doc: docOutside, win: winSelectingText0 };
  assert.equal(resolveCursorSegmentIndex(segments, fromSelection), 0);
  assert.equal(block.resolveCursorSegmentIndex(segments, fromSelection), 0);
  const withOutsidePointer = { doc: docOutside, win: winSelectingText0, pointer: { x: 1, y: 1 } };
  assert.equal(resolveCursorSegmentIndex(segments, withOutsidePointer), 0);
  assert.equal(block.resolveCursorSegmentIndex(segments, withOutsidePointer), 0);

  // 4. Nothing lands in the article -> -1.
  const none = { doc: docOutside, win: { getSelection: () => null }, pointer: { x: 1, y: 1 } };
  assert.equal(resolveCursorSegmentIndex(segments, none), -1);
  assert.equal(resolveCursorSegmentIndex([], fromPointer), -1);
  assert.equal(resolveCursorSegmentIndex(null, fromPointer), -1);
});

// ---------------------------------------------------------------------------
// 3. content.js wiring: click-to-read + read-from-cursor
// ---------------------------------------------------------------------------

test('content.js click-to-read only intercepts clicks in reading mode and jumps with highlight update', () => {
  assert.match(contentSource, /action\s*===\s*'read-from-cursor'/u, 'content handles the read-from-cursor command');
  assert.match(contentSource, /function\s+readFromCursor\s*\(/u);
  assert.match(contentSource, /function\s+jumpToPageSegment\s*\(/u);
  assert.match(contentSource, /function\s+onPageClick\s*\(/u);
  assert.match(contentSource, /listen\(\s*document\s*,\s*'click'\s*,\s*onPageClick\s*,\s*true\s*\)/u);

  const clickStart = contentSource.indexOf('function onPageClick');
  const clickEnd = contentSource.indexOf('function onMouseUp');
  assert.ok(clickStart >= 0 && clickEnd > clickStart);
  const clickBlock = contentSource.slice(clickStart, clickEnd);
  assert.match(clickBlock, /if\s*\(\s*!session\s*\|\|\s*!speaking\s*\)\s*return;/u, 'outside reading mode clicks are untouched');
  assert.match(clickBlock, /resolveCursorSegmentIndex\s*\(/u);
  assert.match(clickBlock, /jumpToPageSegment\s*\(\s*index\s*\)/u);
  assert.match(clickBlock, /isInteractiveClickTarget\s*\(/u, 'links/controls keep normal clicks');
  assert.match(contentSource, /function\s+isInteractiveClickTarget\s*\(/u);

  const jumpStart = contentSource.indexOf('function jumpToPageSegment');
  const jumpEnd = contentSource.indexOf('function readFromCursor');
  assert.ok(jumpStart >= 0 && jumpEnd > jumpStart);
  const jumpBlock = contentSource.slice(jumpStart, jumpEnd);
  assert.match(jumpBlock, /if\s*\(\s*!session\s*\|\|\s*!speaking\s*\)\s*return false;/u);
  assert.match(jumpBlock, /session\.index\s*=\s*target/u);
  assert.match(jumpBlock, /speakPageSegment\s*\(\s*\)/u, 'jumping goes through speakPageSegment (highlight + scroll + persist)');

  const speakBlock = contentSource.slice(
    contentSource.indexOf('function speakPageSegment'),
    contentSource.indexOf('function advancePageSession'),
  );
  assert.match(speakBlock, /highlightSegment\s*\(\s*segment\s*\)/u, 'new segment highlight is updated');
  assert.match(speakBlock, /scrollSegmentIntoView\s*\(\s*segment\s*\)/u);
  assert.match(speakBlock, /persistPagePosition\s*\(\s*session\s*,\s*segment\s*\)/u);

  const cursorStart = contentSource.indexOf('function readFromCursor');
  const cursorEnd = contentSource.indexOf('function startReading');
  assert.ok(cursorStart >= 0 && cursorEnd > cursorStart);
  const cursorBlock = contentSource.slice(cursorStart, cursorEnd);
  assert.match(cursorBlock, /resolveCursorSegmentIndex\s*\(/u);
  assert.match(cursorBlock, /pointer:\s*lastPointer/u, 'uses the last click/cursor coordinates');
  assert.match(cursorBlock, /startPageReading\s*\(\s*'start'\s*,\s*index\s*\)/u, 'starts reading at the resolved segment');
  assert.match(cursorBlock, /selectedText\s*\(\s*\)/u, 'falls back to the selection text');
  assert.match(cursorBlock, /startReading\s*\(\s*fallback\s*\)/u);
  assert.match(contentSource, /function\s+rememberPointer\s*\(/u);
  assert.match(contentSource, /lastPointer\s*=\s*\{\s*x\s*,\s*y\s*\}/u);
  assert.match(contentSource, /pointer:\s*\{\s*x:\s*event\.clientX\s*,\s*y:\s*event\.clientY\s*\}/u);
  assert.match(contentSource, /window\.top\s*&&\s*window\.top\s*!==\s*window/u, 'iframes ignore read-from-cursor');
  assert.doesNotMatch(contentSource, /console\.(?:log|info|warn|error|debug)\s*\(/u, 'content never logs page text');
});

// ---------------------------------------------------------------------------
// 4. popup/options appearance controls + theme contrast + README
// ---------------------------------------------------------------------------

function parseHexColor(value) {
  const text = String(value || '').trim();
  const hex = text.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/iu);
  assert.ok(hex, `expected a hex colour, got "${text}"`);
  const digits = hex[1].length === 3 ? hex[1].split('').map((ch) => ch + ch).join('') : hex[1];
  return [0, 2, 4].map((offset) => parseInt(digits.slice(offset, offset + 2), 16));
}

function relativeLuminance(rgb) {
  const [r, g, b] = rgb.map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(foreground, background) {
  const a = relativeLuminance(parseHexColor(foreground));
  const b = relativeLuminance(parseHexColor(background));
  const light = Math.max(a, b);
  const dark = Math.min(a, b);
  return (light + 0.05) / (dark + 0.05);
}

function parseThemeVars(html) {
  const lightBlock = html.match(/:root\s*\{([\s\S]*?)\}/u);
  const darkBlock = html.match(/:root\[data-theme=["']dark["']\]\s*\{([\s\S]*?)\}/u);
  assert.ok(lightBlock, 'page must define the light :root variables');
  assert.ok(darkBlock, 'page must define :root[data-theme="dark"] variables');
  const parse = (block) => {
    const vars = {};
    for (const match of block.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/giu)) {
      vars[match[1]] = match[2].trim();
    }
    return vars;
  };
  return { light: parse(lightBlock[1]), dark: parse(darkBlock[1]) };
}

const CONTRAST_PAIRS = [
  ['text', 'bg'],
  ['muted', 'bg'],
  ['accent', 'bg'],
  ['accent-contrast', 'accent'],
  ['text', 'card'],
  ['muted', 'card'],
  ['banner-text', 'banner-bg'],
  ['badge-text', 'badge-bg'],
  ['badge-warn-text', 'badge-warn-bg'],
];

for (const file of ['popup.html', 'options.html']) {
  test(`${file}: light/dark CSS variables have sufficient text contrast (>= 4.5:1)`, () => {
    const html = read(file);
    const { light, dark } = parseThemeVars(html);
    for (const [themeName, vars] of [['light', light], ['dark', dark]]) {
      for (const [fg, bg] of CONTRAST_PAIRS) {
        assert.ok(vars[fg], `${file} ${themeName} must define --${fg}`);
        assert.ok(vars[bg], `${file} ${themeName} must define --${bg}`);
        const ratio = contrastRatio(vars[fg], vars[bg]);
        assert.ok(ratio >= 4.5, `${file} ${themeName} --${fg} on --${bg} contrast ${ratio.toFixed(2)} < 4.5`);
      }
    }
    assert.notEqual(light.bg.toLowerCase(), dark.bg.toLowerCase(), 'dark theme changes the background');
  });
}

test('popup.html: font-size slider + theme select, CSS variable applied on body', () => {
  const html = read('popup.html');
  const slider = html.match(/<input[^>]*id=["']popupFontSize["'][^>]*>/u)?.[0];
  assert.ok(slider, 'popup.html must have #popupFontSize');
  assert.match(slider, /type=["']range["']/u);
  assert.match(slider, new RegExp(`min=["']${POPUP_FONT_LIMITS.min}["']`, 'u'));
  assert.match(slider, new RegExp(`max=["']${POPUP_FONT_LIMITS.max}["']`, 'u'));
  assert.match(slider, /value=["']14["']/u);
  assert.match(html, /id=["']valPopupFontSize["']/u);
  assert.match(html, /--popup-font-size/u);
  assert.match(html, /font-size:\s*var\(--popup-font-size\)/u);
  assert.match(html, /prefers-color-scheme/u);

  const select = html.match(/<select[^>]*id=["']popupTheme["'][^>]*>([\s\S]*?)<\/select>/u);
  assert.ok(select, 'popup.html must have #popupTheme');
  const themes = [...select[1].matchAll(/<option\s+value=["']([^"']+)["']/gu)].map((m) => m[1]);
  assert.deepEqual([...themes].sort(), [...POPUP_THEMES].sort(), 'popup offers light/dark/auto');
});

test('popup.js: applies font size/theme immediately, persists both, handles auto + storage sync', () => {
  const js = read('popup.js');
  assert.match(js, /clampPopupFontSize/u);
  assert.match(js, /popupThemeOrDefault/u);
  assert.match(js, /resolvePopupTheme/u);
  assert.match(js, /\$\(\s*'popupFontSize'\s*\)/u);
  assert.match(js, /\$\(\s*'valPopupFontSize'\s*\)/u);
  assert.match(js, /\$\(\s*'popupTheme'\s*\)/u);
  assert.match(js, /function\s+applyPopupAppearance\s*\(/u);
  assert.match(js, /--popup-font-size/u);
  assert.match(js, /root\.dataset\.theme\s*=/u);
  assert.match(js, /prefers-color-scheme:\s*dark/u);
  assert.match(js, /resolvePopupTheme\(\s*theme\s*,\s*systemPrefersDark\(\)\s*\)/u);
  assert.match(js, /chrome\.storage\.sync\.set\(\s*\{\s*popupFontSize\s*\}\s*\)/u);
  assert.match(js, /chrome\.storage\.sync\.set\(\s*\{\s*popupTheme\s*\}\s*\)/u);
  assert.match(js, /popupFontSizeSlider\.addEventListener\(\s*'input'/u);
  assert.match(js, /popupThemeSelect\.addEventListener\(\s*'change'/u);
  assert.match(js, /changes\.popupFontSize/u);
  assert.match(js, /changes\.popupTheme/u);

  // Read from cursor action exposed in popup.
  assert.match(js, /\$\(\s*'readFromCursorButton'\s*\)/u);
  assert.match(js, /action:\s*'read-from-cursor'/u, 'popup sends the read-from-cursor command');
  assert.match(js, /frameId:\s*0/u);
  const html = read('popup.html');
  assert.match(html, /id=["']readFromCursorButton["']/u);
  assert.ok(html.includes('Đọc từ con trỏ'));
});

test('options.html/options.js: shared appearance controls persist + theme applies to options', () => {
  const html = read('options.html');
  const slider = html.match(/<input[^>]*id=["']popupFontSize["'][^>]*>/u)?.[0];
  assert.ok(slider, 'options.html must have #popupFontSize');
  assert.match(slider, new RegExp(`min=["']${POPUP_FONT_LIMITS.min}["']`, 'u'));
  assert.match(slider, new RegExp(`max=["']${POPUP_FONT_LIMITS.max}["']`, 'u'));
  assert.match(slider, /value=["']14["']/u);
  assert.match(html, /id=["']valPopupFontSize["']/u);
  const select = html.match(/<select[^>]*id=["']popupTheme["'][^>]*>([\s\S]*?)<\/select>/u);
  assert.ok(select, 'options.html must have #popupTheme');
  const themes = [...select[1].matchAll(/<option\s+value=["']([^"']+)["']/gu)].map((m) => m[1]);
  assert.deepEqual([...themes].sort(), [...POPUP_THEMES].sort(), 'options offers light/dark/auto');

  const js = read('options.js');
  assert.match(js, /clampPopupFontSize/u);
  assert.match(js, /resolvePopupTheme/u);
  assert.match(js, /\$\(\s*'popupFontSize'\s*\)/u);
  assert.match(js, /\$\(\s*'valPopupFontSize'\s*\)/u);
  assert.match(js, /\$\(\s*'popupTheme'\s*\)/u);
  assert.match(js, /function\s+applyOptionsAppearance\s*\(/u);
  assert.match(js, /root\.dataset\.theme\s*=/u);
  assert.match(js, /prefers-color-scheme:\s*dark/u);
  assert.match(js, /chrome\.storage\.sync\.set\(\s*\{\s*popupFontSize\s*\}\s*\)/u);
  assert.match(js, /chrome\.storage\.sync\.set\(\s*\{\s*popupTheme\s*\}\s*\)/u);
  assert.match(js, /applyOptionsAppearance\(\s*current\s*\)/u);
});

test('README documents click-to-read, read-from-cursor and popup font size/theme', () => {
  const doc = read('README.md');
  assert.match(doc, /TEXT2SPEAK-21/u);
  for (const needle of [
    'Đọc từ đây',
    'Đọc từ con trỏ',
    'click câu/đoạn',
    'Không cản click thường',
    'caretRangeFromPoint',
    'selection start',
    'prefers-color-scheme',
    'Cỡ chữ',
    'theme',
    'popupFontSize',
    'popupTheme',
    '12–20',
  ]) {
    assert.ok(doc.includes(needle), `README must document "${needle}"`);
  }
});
