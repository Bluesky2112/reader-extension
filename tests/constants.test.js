// Unit tests for lib/constants.js - message integrity and settings helpers.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TARGET,
  MSG,
  DEFAULTS,
  PIPER_VOICES,
  HF_MIRRORS,
  voiceOrDefault,
  clampRate,
  formatBytes,
} from '../lib/constants.js';

const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0;

test('TARGET: distinct, non-empty string identifiers', () => {
  const values = Object.values(TARGET);
  assert.ok(values.length >= 3);
  for (const value of values) assert.ok(isNonEmptyString(value), `bad target ${value}`);
  assert.equal(new Set(values).size, values.length, 'targets must be unique');
  assert.ok('BACKGROUND' in TARGET);
  assert.ok('OFFSCREEN' in TARGET);
  assert.ok('UI' in TARGET);
});

test('MSG: distinct, non-empty string message types', () => {
  const values = Object.values(MSG);
  assert.ok(values.length >= 6);
  for (const value of values) assert.ok(isNonEmptyString(value), `bad message type ${value}`);
  assert.equal(new Set(values).size, values.length, 'message types must be unique');
  for (const key of ['SPEAK', 'STOP', 'STATUS', 'WARM', 'MODEL_DOWNLOAD', 'MODEL_REMOVE', 'EVENT']) {
    assert.ok(key in MSG, `MSG.${key} missing`);
  }
});

test('DEFAULTS: values are in the expected ranges', () => {
  assert.equal(typeof DEFAULTS.isEnabled, 'boolean');
  assert.ok(['auto', 'neural', 'system'].includes(DEFAULTS.engine), `bad engine ${DEFAULTS.engine}`);
  assert.ok(isNonEmptyString(DEFAULTS.voiceId), 'voiceId must be a non-empty string');
  assert.ok(DEFAULTS.rate >= 0.5 && DEFAULTS.rate <= 2, `rate out of range: ${DEFAULTS.rate}`);
  assert.equal(typeof DEFAULTS.systemVoiceName, 'string');
});

test('PIPER_VOICES: every voice has the documented shape', () => {
  const entries = Object.entries(PIPER_VOICES);
  assert.ok(entries.length > 0, 'at least one neural voice must be defined');

  for (const [id, voice] of entries) {
    assert.ok(isNonEmptyString(id), 'voice id must be a non-empty string');
    assert.ok(isNonEmptyString(voice.label), `${id}: label`);
    assert.ok(isNonEmptyString(voice.short), `${id}: short`);
    assert.ok(isNonEmptyString(voice.path), `${id}: path`);
    assert.ok(voice.path.endsWith('.onnx'), `${id}: path must point at a .onnx model`);
    assert.equal(typeof voice.bytes, 'number', `${id}: bytes must be a number`);
    assert.ok(Number.isFinite(voice.bytes) && voice.bytes > 0, `${id}: bytes must be > 0`);
    assert.ok(
      voice.sampleRate >= 8000 && voice.sampleRate <= 48000,
      `${id}: sampleRate out of range: ${voice.sampleRate}`,
    );
    assert.ok(isNonEmptyString(voice.note), `${id}: note`);
  }
});

test('PIPER_VOICES: HF_MIRRORS are https piper-voices resolve URLs', () => {
  assert.ok(HF_MIRRORS.length > 0);
  for (const mirror of HF_MIRRORS) {
    assert.ok(mirror.startsWith('https://'), `mirror must be https: ${mirror}`);
    assert.match(mirror, /piper-voices\/resolve\/[^/]+$/u, `mirror must end with a resolve path: ${mirror}`);
  }
});

test('voiceOrDefault: returns known ids and falls back for unknown ones', () => {
  const known = Object.keys(PIPER_VOICES)[0];
  assert.equal(voiceOrDefault(known), known);
  assert.equal(voiceOrDefault(DEFAULTS.voiceId), DEFAULTS.voiceId);
  assert.equal(voiceOrDefault('does-not-exist'), DEFAULTS.voiceId);
  assert.equal(voiceOrDefault(undefined), DEFAULTS.voiceId);
  assert.equal(voiceOrDefault(null), DEFAULTS.voiceId);
});

test('clampRate: clamps to 0.5..2 and falls back for invalid input', () => {
  assert.equal(clampRate(1), 1);
  assert.equal(clampRate(0.5), 0.5);
  assert.equal(clampRate(2), 2);
  assert.equal(clampRate(0.4), 0.5);
  assert.equal(clampRate(-3), 0.5);
  assert.equal(clampRate(3), 2);
  assert.equal(clampRate(1.4), 1.4);

  // Strings with numbers are coerced.
  assert.equal(clampRate('1.4'), 1.4);
  assert.equal(clampRate('0.25'), 0.5);
  assert.equal(clampRate('5'), 2);

  // Invalid input falls back to the default rate.
  assert.equal(clampRate(NaN), DEFAULTS.rate);
  assert.equal(clampRate('abc'), DEFAULTS.rate);
  assert.equal(clampRate(undefined), DEFAULTS.rate);
});

test('formatBytes: B/KB/MB boundaries', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1023), '1023 B');

  assert.equal(formatBytes(1024), '1 KB');
  assert.equal(formatBytes(1536), '2 KB');
  assert.equal(formatBytes(1024 * 1024 - 1), '1024 KB');

  assert.equal(formatBytes(1024 * 1024), '1.0 MB');
  assert.equal(formatBytes(1.5 * 1024 * 1024), '1.5 MB');

  // Non-numeric values are treated as 0.
  assert.equal(formatBytes('nope'), '0 B');
  assert.equal(formatBytes(undefined), '0 B');
});

test('PIPER_VOICES: every model path is named after its voice', () => {
  assert.ok(Object.hasOwn(PIPER_VOICES, DEFAULTS.voiceId), 'DEFAULTS.voiceId must ship');
  for (const [id, voice] of Object.entries(PIPER_VOICES)) {
    assert.ok(voice.bytes > 0, `${id}: bytes must be positive`);
    assert.ok(voice.sampleRate > 0, `${id}: sampleRate must be positive`);
    assert.ok(voice.path.endsWith(`${id}.onnx`), `${id}: path must end in ${id}.onnx`);
  }
});

test('clampRate: exact documented boundaries', () => {
  assert.equal(clampRate(0.1), 0.5);
  assert.equal(clampRate(9), 2);
  assert.equal(clampRate(Number.NaN), 1);
  assert.equal(clampRate(1.3), 1.3);
});
