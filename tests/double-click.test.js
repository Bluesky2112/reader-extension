// Tests for TEXT2SPEAK-22: double-clicking a sentence/paragraph selects the
// whole sentence (or whole paragraph when there is no sentence punctuation)
// and shows the existing Read button, without changing how reading works.
//
// - lib/article.js pure helpers: sentenceBoundsAt(), textOffsetForPosition(),
//   textPositionAtOffset(), textRangePositionsAtSpan().
// - content.js `[article-helpers]` block is extracted and pinned against
//   lib/article.js (parity).
// - content.js wiring static pins: dblclick listener, onDoubleClick only
//   selects + shows the read button (never starts a read), interactive targets
//   keep default behaviour.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  sentenceBoundsAt,
  textOffsetForPosition,
  textPositionAtOffset,
  textRangePositionsAtSpan,
} from '../lib/article.js';

const read = (relative) => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');
const contentSource = read('content.js');

const BLOCK_START = '// [article-helpers:start]';
const BLOCK_END = '// [article-helpers:end]';
const blockStart = contentSource.indexOf(BLOCK_START);
const blockEnd = contentSource.indexOf(BLOCK_END);
assert.ok(blockStart >= 0 && blockEnd > blockStart, 'content.js must delimit its article-helpers block');
const BLOCK_SOURCE = contentSource.slice(blockStart, blockEnd);

const BLOCK_EXPORTS = [
  'sentenceBoundsAt',
  'textOffsetForPosition',
  'textPositionAtOffset',
  'textRangePositionsAtSpan',
];

function loadArticleBlock() {
  const factory = new Function(
    'document',
    'globalThis',
    `${BLOCK_SOURCE}\nreturn { ${BLOCK_EXPORTS.join(', ')} };`,
  );
  return factory(null, {});
}

const slice = (text, bounds) => text.slice(bounds.start, bounds.end);

// ---------------------------------------------------------------------------
// 1. lib/article.js pure helpers
// ---------------------------------------------------------------------------

test('sentenceBoundsAt picks the sentence around the offset, trimming whitespace', () => {
  const text = 'Câu một. Câu hai! Câu ba?';
  assert.equal(slice(text, sentenceBoundsAt(text, text.indexOf('một'))), 'Câu một.');
  assert.equal(slice(text, sentenceBoundsAt(text, text.indexOf('hai'))), 'Câu hai!');
  assert.equal(slice(text, sentenceBoundsAt(text, text.indexOf('ba'))), 'Câu ba?');

  const padded = '  Hello world.   Second one!  ';
  assert.equal(slice(padded, sentenceBoundsAt(padded, padded.indexOf('world'))), 'Hello world.');
  assert.equal(slice(padded, sentenceBoundsAt(padded, padded.indexOf('Second'))), 'Second one!');
});

test('sentenceBoundsAt selects the whole paragraph when no sentence punctuation exists', () => {
  const text = '  một đoạn văn không có dấu câu  ';
  assert.deepEqual(sentenceBoundsAt(text, 6), { start: 2, end: text.trim().length + 2 });
  assert.equal(slice(text, sentenceBoundsAt(text, 6)), 'một đoạn văn không có dấu câu');

  const single = 'Chỉ một câu duy nhất.';
  assert.equal(slice(single, sentenceBoundsAt(single, 4)), single);
});

test('sentenceBoundsAt handles decimals, ellipsis and closing quotes', () => {
  const text = 'Giá 3.14 hôm nay. Câu tiếp theo...';
  assert.equal(slice(text, sentenceBoundsAt(text, text.indexOf('hôm'))), 'Giá 3.14 hôm nay.');
  assert.equal(slice(text, sentenceBoundsAt(text, text.indexOf('tiếp'))), 'Câu tiếp theo...');

  const quoted = 'First one. "Second one!" Third.';
  assert.equal(slice(quoted, sentenceBoundsAt(quoted, quoted.indexOf('Second'))), '"Second one!"');
});

test('sentenceBoundsAt tolerates empty/invalid input and out-of-range offsets', () => {
  assert.deepEqual(sentenceBoundsAt('', 5), { start: 0, end: 0 });
  assert.deepEqual(sentenceBoundsAt(null, 0), { start: 0, end: 0 });
  assert.deepEqual(sentenceBoundsAt('   ', 1), { start: 0, end: 0 });
  const text = 'One. Two.';
  assert.equal(slice(text, sentenceBoundsAt(text, -5)), 'One.');
  assert.equal(slice(text, sentenceBoundsAt(text, 999)), 'Two.');
  assert.equal(slice(text, sentenceBoundsAt(text, NaN)), 'One.');
  assert.equal(slice('One. ', sentenceBoundsAt('One. ', 4)), 'One.', 'trailing whitespace maps to previous sentence');
});

test('textOffsetForPosition/textPositionAtOffset map across multiple text nodes', () => {
  const a = { nodeType: 3 };
  const b = { nodeType: 3 };
  const c = { nodeType: 3 };
  const parts = [
    { node: a, text: 'First sentence. ' },
    { node: null, text: ' ' },
    { node: b, text: 'Second ' },
    { node: c, text: 'sentence!' },
  ];
  const full = parts.map((part) => part.text).join('');
  assert.equal(textOffsetForPosition(parts, { node: b, offset: 3 }), full.indexOf('Second') + 3);
  assert.equal(textOffsetForPosition(parts, { node: a, offset: 0 }), 0);
  assert.equal(textOffsetForPosition(parts, { node: { nodeType: 3 }, offset: 0 }), -1);
  assert.equal(textOffsetForPosition(parts, null), -1);
  assert.equal(textOffsetForPosition([], { node: a, offset: 0 }), -1);

  assert.deepEqual(textPositionAtOffset(parts, 0), { node: a, offset: 0 });
  assert.deepEqual(textPositionAtOffset(parts, full.indexOf('Second') + 3), { node: b, offset: 3 });
  assert.deepEqual(textPositionAtOffset(parts, full.length), { node: c, offset: 'sentence!'.length });
  assert.equal(textPositionAtOffset(parts, -1)?.node, a);
  // Offsets landing inside a placeholder (no node, e.g. <br>) snap to the next text node.
  const snapped = textPositionAtOffset(
    [{ node: a, text: 'One' }, { node: null, text: ' ' }, { node: b, text: 'Two' }],
    3,
  );
  assert.deepEqual(snapped, { node: b, offset: 0 });
  assert.equal(textPositionAtOffset([], 0), null);
  assert.equal(textPositionAtOffset([{ node: null, text: '' }], 0), null);
});

test('textRangePositionsAtSpan builds start/end endpoints for a sentence span', () => {
  const a = { nodeType: 3 };
  const b = { nodeType: 3 };
  const c = { nodeType: 3 };
  const parts = [
    { node: a, text: 'First sentence. ' },
    { node: b, text: 'Second ' },
    { node: c, text: 'sentence!' },
  ];
  const full = parts.map((part) => part.text).join('');
  const secondOffset = full.indexOf('Second') + 2;
  const span = sentenceBoundsAt(full, secondOffset);
  assert.equal(full.slice(span.start, span.end), 'Second sentence!');
  assert.deepEqual(textRangePositionsAtSpan(parts, span), {
    startNode: b,
    startOffset: 0,
    endNode: c,
    endOffset: 'sentence!'.length,
  });
  assert.equal(textRangePositionsAtSpan(parts, null), null);
  assert.equal(textRangePositionsAtSpan([], { start: 0, end: 1 }), null);
});

// ---------------------------------------------------------------------------
// 2. content.js helper block parity with lib/article.js
// ---------------------------------------------------------------------------

test('content.js [article-helpers] sentence/offset helpers match lib/article.js', () => {
  for (const name of BLOCK_EXPORTS) {
    assert.match(BLOCK_SOURCE, new RegExp(`function\\s+${name}\\s*\\(`, 'u'), `content block must define ${name}`);
  }
  const block = loadArticleBlock();

  const samples = [
    'Câu một. Câu hai! Câu ba?',
    '  một đoạn văn không có dấu câu  ',
    'Giá 3.14 hôm nay. Câu tiếp theo...',
    'First one. "Second one!" Third.',
    'One. Two.',
    '',
  ];
  for (const text of samples) {
    for (const offset of [0, 2, 5, 12, 40, text.length]) {
      assert.deepEqual(block.sentenceBoundsAt(text, offset), sentenceBoundsAt(text, offset));
    }
  }

  const a = { nodeType: 3 };
  const b = { nodeType: 3 };
  const parts = [
    { node: a, text: 'First sentence. ' },
    { node: b, text: 'Second sentence!' },
  ];
  for (const offset of [0, 5, 16, 24, 32, 999]) {
    assert.deepEqual(block.textPositionAtOffset(parts, offset), textPositionAtOffset(parts, offset));
  }
  for (const position of [
    { node: a, offset: 0 },
    { node: a, offset: 6 },
    { node: b, offset: 4 },
    { node: {}, offset: 1 },
  ]) {
    assert.equal(block.textOffsetForPosition(parts, position), textOffsetForPosition(parts, position));
  }
  const span = sentenceBoundsAt(parts.map((part) => part.text).join(''), 20);
  assert.deepEqual(block.textRangePositionsAtSpan(parts, span), textRangePositionsAtSpan(parts, span));
});

// ---------------------------------------------------------------------------
// 3. content.js wiring: double-click selects + shows read button, no auto-read
// ---------------------------------------------------------------------------

test('content.js registers a dblclick listener for onDoubleClick', () => {
  assert.match(contentSource, /function\s+onDoubleClick\s*\(/u);
  assert.match(contentSource, /listen\(\s*document\s*,\s*'dblclick'\s*,\s*onDoubleClick\s*,\s*true\s*\)/u);
  assert.match(contentSource, /function\s+selectSentenceOrParagraph\s*\(/u);
  assert.match(contentSource, /function\s+findTextBlock\s*\(/u);
  assert.match(contentSource, /function\s+applyRangeSelection\s*\(/u);
});

test('onDoubleClick selects the sentence/paragraph and shows the read button without starting a read', () => {
  const start = contentSource.indexOf('function onDoubleClick');
  const end = contentSource.indexOf('function onMouseUp');
  assert.ok(start >= 0 && end > start, 'onDoubleClick must sit before onMouseUp');
  const block = contentSource.slice(start, end);

  assert.match(block, /!enabled/u, 'disabled extension keeps normal double-click');
  assert.match(block, /isOwnElement\s*\(/u, 'double-click on extension UI is ignored');
  assert.match(block, /isInteractiveClickTarget\s*\(/u, 'links/controls keep normal double-click');
  assert.match(block, /selectSentenceOrParagraph\s*\(\s*event\s*\)/u);
  assert.match(block, /reportSelectionState\s*\(\s*\)/u);
  assert.match(block, /showReadButton\s*\(\s*event\.clientX\s*,\s*event\.clientY\s*,\s*text\s*\)/u);
  assert.match(block, /selectedText\s*\(\s*\)/u);

  // Reading is not changed: double-click never starts a read by itself.
  assert.doesNotMatch(block, /startReading\s*\(/u);
  assert.doesNotMatch(block, /startPageReading\s*\(/u);
  assert.doesNotMatch(block, /tts\/speak/u);
});

test('selectSentenceOrParagraph selects the sentence span via the Selection API', () => {
  const start = contentSource.indexOf('function selectSentenceOrParagraph');
  const end = contentSource.indexOf('function onDoubleClick');
  assert.ok(start >= 0 && end > start);
  const block = contentSource.slice(start, end);

  assert.match(block, /doubleClickTextPosition\s*\(\s*event\s*\)/u, 'resolves the click caret first');
  assert.match(block, /findTextBlock\s*\(/u);
  assert.match(block, /collectLeafTextParts\s*\(/u);
  assert.match(block, /textOffsetForPosition\s*\(/u);
  assert.match(block, /sentenceBoundsAt\s*\(/u);
  assert.match(block, /textRangePositionsAtSpan\s*\(/u);
  assert.match(block, /document\.createRange\s*\(\s*\)/u);
  assert.match(block, /range\.setStart\s*\(/u);
  assert.match(block, /range\.setEnd\s*\(/u);
  assert.match(block, /applyRangeSelection\s*\(\s*range\s*\)/u);

  const applyStart = contentSource.indexOf('function applyRangeSelection');
  const applyEnd = contentSource.indexOf('function selectSentenceOrParagraph');
  assert.ok(applyStart >= 0 && applyEnd > applyStart);
  const applyBlock = contentSource.slice(applyStart, applyEnd);
  assert.match(applyBlock, /selection\.removeAllRanges\s*\(\s*\)/u);
  assert.match(applyBlock, /selection\.addRange\s*\(\s*range\s*\)/u);

  const posStart = contentSource.indexOf('function doubleClickTextPosition');
  const posEnd = contentSource.indexOf('function applyRangeSelection');
  assert.ok(posStart >= 0 && posEnd > posStart);
  const posBlock = contentSource.slice(posStart, posEnd);
  assert.match(posBlock, /caretPositionAtPoint\s*\(/u);
  assert.match(posBlock, /selectionStartPosition\s*\(/u, 'falls back to the current selection start');
  assert.match(posBlock, /selection\.isCollapsed\s*===\s*false/u, 'ignores collapsed selections');
});

test('findTextBlock stops at paragraph-like block tags and ignores non-block nodes', () => {
  const start = contentSource.indexOf('function findTextBlock');
  const end = contentSource.indexOf('function doubleClickTextPosition');
  assert.ok(start >= 0 && end > start);
  const block = contentSource.slice(start, end);
  assert.match(block, /PAGE_BLOCK_TAGS\.includes\s*\(/u);
  assert.match(block, /nodeType\s*===\s*3\s*\?\s*node\.parentNode\s*:\s*node/u);
});

test('existing click-to-read and reading pipeline stay untouched', () => {
  // Reading mode click still jumps page reading; selection reading unchanged.
  assert.match(contentSource, /function\s+onPageClick\s*\(/u);
  assert.match(contentSource, /if\s*\(\s*!session\s*\|\|\s*!speaking\s*\)\s*return;/u);
  assert.match(contentSource, /jumpToPageSegment\s*\(\s*index\s*\)/u);
  assert.match(contentSource, /function\s+jumpToPageSegment\s*\(/u);
  assert.match(contentSource, /function\s+readFromCursor\s*\(/u);
  assert.match(contentSource, /startPageReading\s*\(\s*'start'\s*,\s*index\s*\)/u);
  assert.doesNotMatch(contentSource, /console\.(?:log|info|warn|error|debug)\s*\(/u);
});
