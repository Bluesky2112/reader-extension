// Text normalisation and sentence/clause chunking.
//
// Chunking exists for one reason: time-to-first-audio. The neural engine is fast
// enough per sentence, but a whole article would take far too long before the
// first sound. We synthesise a short first chunk, start playback, and keep
// synthesising the rest while the user is already listening.

import { CHUNK_LIMITS } from './constants.js';

const SENTENCE_BOUNDARY = /(?<=[.!?…])\s+/u;
const CLAUSE_BOUNDARY = /(?<=[,;:—–])\s+/u;
const NEWLINE = /\n+/u;

/**
 * Collapse whitespace without changing the words. Keeps single newlines as
 * paragraph hints so they can act as sentence boundaries later.
 */
export function normalizeText(text) {
  return String(text ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/** Split normalised text into sentences (newlines are treated as boundaries). */
export function splitSentences(text) {
  const normalized = normalizeText(text);
  if (!normalized) return [];
  return normalized
    .split(NEWLINE)
    .flatMap((part) => part.split(SENTENCE_BOUNDARY))
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/**
 * Split a long segment into pieces of at most `maxLength` characters, preferring
 * clause boundaries and never cutting inside a word. A word longer than the
 * limit is emitted on its own (URLs, IDs).
 */
export function splitLongSegment(segment, maxLength = CHUNK_LIMITS.max) {
  const text = String(segment ?? '').trim();
  if (!text) return [];
  if (text.length <= maxLength) return [text];

  const pieces = [];
  let current = '';
  const flush = () => {
    const value = current.trim();
    if (value) pieces.push(value);
    current = '';
  };

  for (const clause of text.split(CLAUSE_BOUNDARY)) {
    for (const word of clause.trim().split(/\s+/)) {
      if (!word) continue;
      if (current && current.length + 1 + word.length > maxLength) flush();
      current = current ? `${current} ${word}` : word;
    }
  }
  flush();
  return pieces;
}

/**
 * Turn a passage into ordered speech chunks.
 *
 * - the first chunk is kept short so playback starts quickly;
 * - later chunks pack whole sentences (or clauses) up to `max` characters;
 * - concatenating the result reproduces the normalised input, so no words are
 *   lost or duplicated by chunking.
 */
export function chunkForSpeech(text, options = {}) {
  const firstMax = Math.max(20, Number(options.firstMax) || CHUNK_LIMITS.first);
  const max = Math.max(firstMax, Number(options.max) || CHUNK_LIMITS.max);

  const sentences = splitSentences(text);
  if (sentences.length === 0) return [];

  const firstPieces = splitLongSegment(sentences[0], firstMax);
  const chunks = [firstPieces[0]];

  const rest = [...firstPieces.slice(1), ...sentences.slice(1)];
  let buffer = '';
  const flush = () => {
    const value = buffer.trim();
    if (value) chunks.push(value);
    buffer = '';
  };

  for (const segment of rest) {
    const parts = segment.length > max ? splitLongSegment(segment, max) : [segment];
    for (const part of parts) {
      if (buffer && buffer.length + 1 + part.length > max) flush();
      buffer = buffer ? `${buffer} ${part}` : part;
    }
  }
  flush();

  return chunks.filter((chunk) => chunk.trim().length > 0);
}

/** Word sequence of a passage, used by tests to prove chunking is lossless. */
export function wordsOf(text) {
  return normalizeText(text)
    .replace(/\n+/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}
