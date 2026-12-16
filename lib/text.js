// Text normalisation and sentence chunking.
//
// Chunking exists for one reason: time-to-first-audio. The neural engine
// streams one sentence per frame, and the OS-voice fallback speaks one sentence
// per utterance. Both boundaries are real punctuation/newlines only - a
// sentence must never be split at a character count, because restarting the
// engine mid-sentence (without any punctuation) sounds like a false sentence
// break. The native host splits long audio into transport frames instead.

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
 * Turn a passage into ordered speech chunks for the OS-voice fallback.
 *
 * Each chunk is one complete sentence (split only at punctuation `.!?…` or a
 * newline). Sentences are never cut at a character limit: an utterance boundary
 * resets the engine's prosody and inserts a pause, which made unpunctuated text
 * sound chopped mid-sentence even though there was no `.` or `,` to justify a
 * break. A long sentence is spoken as one utterance by `speechSynthesis`.
 * Concatenating the chunks reproduces the normalised input words, so no words
 * are lost or duplicated.
 */
export function chunkForSpeech(text) {
  return splitSentences(text);
}

/** Word sequence of a passage, used by tests to prove chunking is lossless. */
export function wordsOf(text) {
  return normalizeText(text)
    .replace(/\n+/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}
