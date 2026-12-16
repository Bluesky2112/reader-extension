// Unit tests for lib/text.js - normalisation and chunking.
//
// These are pure functions, so the whole file is deterministic and needs no
// browser. Run with: `npm test` (or `npm.cmd test` on Windows).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeText,
  splitSentences,
  splitLongSegment,
  chunkForSpeech,
  wordsOf,
} from '../lib/text.js';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Sequence of whitespace-separated tokens (same semantics as wordsOf). */
const tokens = (text) =>
  String(text ?? '')
    .split(/\s+/u)
    .filter(Boolean);

test('normalizeText: collapses whitespace, NBSP and line endings', () => {
  assert.equal(normalizeText('  Hello   world  '), 'Hello world');
  assert.equal(normalizeText('a\u00a0b'), 'a b');
  assert.equal(normalizeText('a\r\nb\rc'), 'a\nb\nc');
  assert.equal(normalizeText('a\t\tb\f\vc'), 'a b c');
  assert.equal(normalizeText('a\n\n\nb'), 'a\nb');
  assert.equal(normalizeText('\n\n  x  \n\n'), 'x');
});

test('normalizeText: empty-ish input becomes an empty string', () => {
  assert.equal(normalizeText(''), '');
  assert.equal(normalizeText('   \n\t '), '');
  assert.equal(normalizeText(null), '');
  assert.equal(normalizeText(undefined), '');
});

test('splitSentences: splits on . ! ? and ellipsis, never emits empty strings', () => {
  assert.deepEqual(splitSentences('Hello. World! Really?'), ['Hello.', 'World!', 'Really?']);
  assert.deepEqual(splitSentences('Vậy… sao?'), ['Vậy…', 'sao?']);
  assert.deepEqual(splitSentences('Hello.  World.'), ['Hello.', 'World.']);
  assert.deepEqual(splitSentences('No boundary here'), ['No boundary here']);
  for (const sentence of splitSentences('One. Two! Three? Four… Five.')) {
    assert.equal(sentence.trim(), sentence);
    assert.ok(sentence.length > 0);
  }
});

test('splitSentences: newlines are sentence boundaries', () => {
  assert.deepEqual(splitSentences('One\nTwo\n\nThree'), ['One', 'Two', 'Three']);
});

test('splitSentences: empty and whitespace-only input yield []', () => {
  assert.deepEqual(splitSentences(''), []);
  assert.deepEqual(splitSentences('   \n\t '), []);
});

test('splitLongSegment: returns one piece when it already fits', () => {
  assert.deepEqual(splitLongSegment('short text', 100), ['short text']);
  // Exactly at the limit is still "one piece".
  assert.deepEqual(splitLongSegment('abcde', 5), ['abcde']);
});

test('splitLongSegment: empty input yields []', () => {
  assert.deepEqual(splitLongSegment('', 10), []);
  assert.deepEqual(splitLongSegment('   ', 10), []);
});

test('splitLongSegment: never cuts a word and keeps every word in order', () => {
  const text = 'alpha bravo charlie delta';
  const pieces = splitLongSegment(text, 12);
  assert.deepEqual(pieces, ['alpha bravo', 'charlie', 'delta']);
  assert.deepEqual(pieces.join(' ').split(/\s+/u), tokens(text));
  for (const piece of pieces) assert.ok(piece.length <= 12, `"${piece}" exceeds max`);
});

test('splitLongSegment: a word longer than max is emitted alone', () => {
  const pieces = splitLongSegment('a supercalifragilistic b', 10);
  assert.deepEqual(pieces, ['a', 'supercalifragilistic', 'b']);
  // The over-limit piece is a single word, not a truncated word.
  for (const piece of pieces) {
    if (piece.length > 10) assert.ok(!/\s/u.test(piece), 'over-limit piece must be one word');
  }
});

test('splitLongSegment: pieces respect max except a single long word', () => {
  const text = 'The quick brown fox jumps over the lazy dog again and again and again';
  const pieces = splitLongSegment(text, 20);
  assert.ok(pieces.length > 1);
  assert.deepEqual(pieces.join(' ').split(/\s+/u), tokens(text));
  for (const piece of pieces) {
    if (piece.length > 20) assert.ok(!/\s/u.test(piece), `"${piece}" must be a single long word`);
  }
});

test('chunkForSpeech: empty and whitespace-only input yield []', () => {
  assert.deepEqual(chunkForSpeech(''), []);
  assert.deepEqual(chunkForSpeech('   \n\t '), []);
  assert.deepEqual(chunkForSpeech(null), []);
});

test('chunkForSpeech: keeps whole sentences even when limits are passed, and is lossless', () => {
  const sentences = [
    'This is a fairly long first sentence that should be cut early.',
    'Then a second sentence follows with several words.',
    'Finally a third one.',
  ];
  const text = sentences.join(' ');
  const chunks = chunkForSpeech(text, { firstMax: 40, max: 60 });

  assert.deepEqual(chunks, sentences, 'each sentence stays one whole chunk; character limits must not cut it');
  // Concatenating every chunk must reproduce the original words exactly.
  assert.deepEqual(chunks.flatMap((c) => c.split(/\s+/u)).filter(Boolean), wordsOf(text));
});

test('chunkForSpeech: keeps a single very long sentence as one chunk', () => {
  const longSentence = Array.from({ length: 50 }, () => 'alpha').join(' ');
  assert.ok(longSentence.length > 200, `expected a long sentence, got ${longSentence.length} chars`);
  const chunks = chunkForSpeech(longSentence, { firstMax: 90, max: 200 });

  assert.deepEqual(chunks, [longSentence], 'a long sentence must not be split at a character limit');
  assert.deepEqual(chunks.flatMap((c) => c.split(/\s+/u)).filter(Boolean), wordsOf(longSentence));
});

test('chunkForSpeech: default limits do not split a long unpunctuated sentence', () => {
  const longSentence = Array.from({ length: 60 }, () => 'word').join(' ');
  assert.ok(longSentence.length > 90, `expected a long sentence, got ${longSentence.length} chars`);
  const chunks = chunkForSpeech(longSentence);
  assert.deepEqual(chunks, [longSentence], 'the default limits must not split an unpunctuated sentence');
  assert.deepEqual(chunks.flatMap((c) => c.split(/\s+/u)).filter(Boolean), wordsOf(longSentence));
});

test('chunkForSpeech: long unpunctuated Vietnamese passage stays one whole chunk', () => {
  const passage =
    'Xin chào mọi người hôm nay chúng ta sẽ cùng nhau tìm hiểu về một đoạn văn tiếng Việt ' +
    'rất dài nhưng hoàn toàn không có dấu câu nào được đặt ở giữa các từ cho đến hết câu';
  const normalized = normalizeText(passage);
  assert.ok(normalized.length > 90, `passage must exceed 90 chars, got ${normalized.length}`);
  assert.ok(!/[.!?…,;:—–]/u.test(normalized), 'the passage must contain no punctuation');

  const chunks = chunkForSpeech(passage);
  assert.equal(chunks.length, 1, `expected one chunk, got ${chunks.length}`);
  assert.equal(chunks[0], normalized, 'the whole passage must be spoken as a single chunk');
});

test('wordsOf: removes newlines and collapses whitespace', () => {
  assert.deepEqual(wordsOf('  Hello\n\nworld\t again '), ['Hello', 'world', 'again']);
  assert.deepEqual(wordsOf('a  b'), ['a', 'b']);
  assert.deepEqual(wordsOf(''), []);
  assert.deepEqual(wordsOf('   '), []);
});

test('chunkForSpeech: Vietnamese punctuation and newlines are lossless and never empty', () => {
  // Expected words are read directly off the passage, not produced by chunking.
  const text =
    'Xin chào thế giới! Đây là bài kiểm tra; nó có dấu phẩy, dấu hai chấm: và dấu gạch — ngắt câu.\n' +
    'Dòng thứ hai có nhiều từ hơn để buộc bộ chia nhỏ phải tách thành vài đoạn.\n\n' +
    'Bạn có nghe rõ không? Cuối cùng là dấu chấm lửng…';
  const expectedWords = [
    'Xin', 'chào', 'thế', 'giới!',
    'Đây', 'là', 'bài', 'kiểm', 'tra;', 'nó', 'có', 'dấu', 'phẩy,', 'dấu', 'hai', 'chấm:',
    'và', 'dấu', 'gạch', '—', 'ngắt', 'câu.',
    'Dòng', 'thứ', 'hai', 'có', 'nhiều', 'từ', 'hơn', 'để', 'buộc', 'bộ', 'chia', 'nhỏ',
    'phải', 'tách', 'thành', 'vài', 'đoạn.',
    'Bạn', 'có', 'nghe', 'rõ', 'không?', 'Cuối', 'cùng', 'là', 'dấu', 'chấm', 'lửng…',
  ];

  const chunks = chunkForSpeech(text);
  assert.equal(chunks[0], 'Xin chào thế giới!', 'the short first sentence is its own chunk');
  assert.deepEqual(chunks.flatMap((chunk) => chunk.split(/\s+/u)).filter(Boolean), expectedWords);
  for (const chunk of chunks) {
    assert.ok(chunk.trim().length > 0, `whitespace-only chunk: ${JSON.stringify(chunk)}`);
    assert.ok(!chunk.includes('\n'), 'chunks must not keep raw newlines');
  }
});

test('chunkForSpeech: a long unbroken token keeps its whole sentence in one chunk', () => {
  const token = 'x'.repeat(250);
  const text = `Ngắn ${token} kết thúc.`;
  const chunks = chunkForSpeech(text);

  assert.deepEqual(chunks, [text], 'the sentence containing a long token stays one whole chunk');
  assert.equal(chunks.length, 1);
  assert.ok(chunks[0].includes(token), 'the long token must survive intact');
  assert.deepEqual(
    chunks.flatMap((chunk) => chunk.split(/\s+/u)).filter(Boolean),
    ['Ngắn', token, 'kết', 'thúc.'],
  );
});

// ---------------------------------------------------------------------------
// punctuation preservation (the host turns `, . ? ! …` and newlines into real
// pauses, so chunking must not eat them)
// ---------------------------------------------------------------------------

test('normalizeText: punctuation and paragraph newlines survive', () => {
  const text = 'Một, hai; ba: bốn — năm. Sáu? Bảy! Tám…\nChín.';
  assert.equal(normalizeText(text), text, 'normalisation must not rewrite punctuation');

  for (const mark of [',', ';', ':', '—', '.', '?', '!', '…']) {
    assert.ok(normalizeText(text).includes(mark), `punctuation ${mark} must survive normalisation`);
  }
  assert.ok(normalizeText(text).includes('\n'), 'a single newline must survive normalisation');
  assert.equal(normalizeText('a\n\n\nb'), 'a\nb', 'blank lines collapse to one paragraph break, not to a space');
});

test('chunkForSpeech: concatenating the chunks reproduces the normalised input', () => {
  // No newlines here, so the chunks join back to exactly the normalised input.
  const text = 'Một, hai; ba: bốn — năm. Sáu? Bảy! Tám…';
  const normalized = normalizeText(text);
  const chunks = chunkForSpeech(text);

  assert.ok(chunks.length > 0);
  assert.equal(chunks.join(' '), normalized, 'chunking must be lossless');
  for (const mark of [',', ';', ':', '—', '.', '?', '!', '…']) {
    assert.ok(chunks.join(' ').includes(mark), `punctuation ${mark} must survive chunking`);
  }
});

test('chunkForSpeech: newlines are boundaries, every other character is preserved', () => {
  const text = 'Dòng một,\nDòng hai. Kết thúc…';
  const normalized = normalizeText(text);
  assert.ok(normalized.includes('\n'), 'the paragraph break exists before chunking');

  const chunks = chunkForSpeech(text);
  // lib/text.js documents newlines as sentence boundaries, so they become the
  // single space that joins chunks; nothing else may change.
  assert.equal(chunks.join(' '), normalized.replace(/\n+/gu, ' '), 'newlines become word separators, not lost text');
  for (const mark of [',', '.', '…']) {
    assert.ok(chunks.join(' ').includes(mark), `punctuation ${mark} must survive chunking`);
  }
  for (const chunk of chunks) {
    assert.ok(!chunk.includes('\n'), 'a chunk must not keep a raw newline');
  }
});
