// Unit tests for lib/constants.js - the single source of truth shared by the
// service worker, the offscreen document, the popup and the tests.
//
// The Piper engine and its constants (PIPER_VOICES / HF_MIRRORS / INIT_TOTAL_MS)
// are gone: the voice catalogue now comes from the native host, so this file
// pins the message protocol, the stored-settings defaults and the two small
// normalisers instead.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  TARGET,
  MSG,
  PLAYBACK_MSG,
  ENGINES,
  DEFAULT_VOICE_ID,
  DEFAULTS,
  DEFAULT_LANG,
  CHUNK_LIMITS,
  SPEAK_WATCHDOG_MS,
  voiceOrDefault,
  clampRate,
  engineOrDefault,
} from '../lib/constants.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');

const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0;

/** Python integer literals may contain `_` separators: 48_000 -> 48000. */
const pythonInt = (source, name) => {
  const match = source.match(new RegExp(`^${name}\\s*=\\s*([0-9_]+)\\s*$`, 'mu'));
  assert.ok(match, `host source must define ${name}`);
  return Number(match[1].replace(/_/gu, ''));
};

// ---------------------------------------------------------------------------
// message protocol
// ---------------------------------------------------------------------------

test('TARGET: three distinct, non-empty string identifiers', () => {
  assert.deepEqual(Object.keys(TARGET).sort(), ['BACKGROUND', 'OFFSCREEN', 'UI']);

  const values = Object.values(TARGET);
  for (const value of values) assert.ok(isNonEmptyString(value), `bad target ${value}`);
  assert.equal(new Set(values).size, values.length, 'targets must be unique');
});

test('MSG: the shipped message types, all namespaced tts/*', () => {
  // Exact key set: a renamed/removed message must show up as a test failure,
  // because background.js / offscreen.js / content.js switch on these values.
  // The `tts/native/*` family is the service-worker <-> offscreen relay, which
  // exists because offscreen documents cannot call chrome.runtime.connectNative.
  assert.deepEqual(Object.keys(MSG).sort(), [
    'EVENT',
    'HELLO',
    'NATIVE_CONNECT',
    'NATIVE_FRAME',
    'NATIVE_SPEAK',
    'NATIVE_STATUS',
    'NATIVE_STOP',
    'NATIVE_VOICES',
    'NATIVE_WARM',
    'SPEAK',
    'STATUS',
    'STOP',
    'VOICES',
    'WARM',
  ]);

  const values = Object.values(MSG);
  for (const value of values) {
    assert.ok(isNonEmptyString(value), `bad message type ${value}`);
    assert.match(value, /^tts\/(?:native\/)?[a-z]+$/u, `message type must be tts/<name> or tts/native/<name>: ${value}`);
  }
  assert.equal(new Set(values).size, values.length, 'message types must be unique');

  // The removed Piper download flow must not sneak back in.
  assert.ok(!('MODEL_DOWNLOAD' in MSG), 'MSG.MODEL_DOWNLOAD belonged to the removed Piper engine');
  assert.ok(!('MODEL_REMOVE' in MSG), 'MSG.MODEL_REMOVE belonged to the removed Piper engine');
});

test('PLAYBACK_MSG: additive tts/* pause/resume/update types, disjoint from MSG', () => {
  assert.deepEqual(Object.keys(PLAYBACK_MSG).sort(), ['PAUSE', 'RESUME', 'UPDATE']);
  assert.deepEqual(PLAYBACK_MSG, {
    PAUSE: 'tts/pause',
    RESUME: 'tts/resume',
    UPDATE: 'tts/update',
  });

  const values = Object.values(PLAYBACK_MSG);
  for (const value of values) {
    assert.ok(isNonEmptyString(value), `bad playback message type ${value}`);
    assert.match(value, /^tts\/[a-z]+$/u, `playback message must be tts/<name>: ${value}`);
  }
  assert.equal(new Set(values).size, values.length, 'playback message types must be unique');

  // Playback controls are additive: MSG keeps its exact key set (pinned above)
  // and no value may collide with an existing protocol message.
  const msgValues = new Set(Object.values(MSG));
  for (const value of values) {
    assert.ok(!msgValues.has(value), `PLAYBACK_MSG value ${value} must not collide with MSG`);
  }
  for (const key of Object.keys(MSG)) {
    assert.ok(!(key in PLAYBACK_MSG), `PLAYBACK_MSG must not reuse MSG.${key}`);
  }
});

test('ENGINES: exactly the three documented modes', () => {
  assert.deepEqual(ENGINES, ['auto', 'native', 'system']);
});

// ---------------------------------------------------------------------------
// defaults (stored settings)
// ---------------------------------------------------------------------------

test('DEFAULTS: the documented settings shape', () => {
  assert.deepEqual(Object.keys(DEFAULTS).sort(), [
    'cleanAbbreviations',
    'cleanText',
    'engine',
    'isEnabled',
    'normalizeSpeech',
    'popupFontSize',
    'popupTheme',
    'preload',
    'rate',
    'speechDictionary',
    'systemVoiceName',
    'voiceId',
  ]);

  assert.equal(DEFAULTS.isEnabled, true);
  assert.equal(DEFAULTS.engine, 'auto', 'first run must not force the native host');
  assert.ok(ENGINES.includes(DEFAULTS.engine), 'default engine must be a known mode');
  assert.equal(DEFAULTS.rate, 1.0);
  assert.equal(DEFAULTS.systemVoiceName, '', 'an empty system voice means "pick a Vietnamese one"');
  assert.equal(DEFAULTS.preload, true, 'the model should be warm at browser start');
  assert.equal(DEFAULTS.normalizeSpeech, true, 'built-in Vietnamese normalisation is on by default');
  assert.equal(DEFAULTS.cleanText, true, 'text cleaning (markdown/emoji/URL) is on by default');
  assert.equal(DEFAULTS.cleanAbbreviations, true, 'Vietnamese abbreviation expansion is on by default');
  assert.deepEqual(DEFAULTS.speechDictionary, [], 'the custom dictionary starts empty');
});

test('DEFAULTS.voiceId: the first voice of the local VieNeu install is "Adam bựa"', () => {
  assert.equal(DEFAULT_VOICE_ID, 'Adam bựa');
  assert.equal(DEFAULTS.voiceId, DEFAULT_VOICE_ID);
  assert.equal(DEFAULT_LANG, 'vi-VN');
});

test('CHUNK_LIMITS and SPEAK_WATCHDOG_MS: the documented numbers', () => {
  assert.deepEqual(CHUNK_LIMITS, { first: 90, max: 220 });
  assert.ok(CHUNK_LIMITS.first <= CHUNK_LIMITS.max, 'first chunk must not exceed the maximum');
  assert.equal(SPEAK_WATCHDOG_MS, 35_000);
});

// ---------------------------------------------------------------------------
// host contract: the JS defaults must agree with the Python host
// ---------------------------------------------------------------------------

test('host contract: sample rate 48 kHz, default voice and text cap match lib/constants.js', () => {
  // The frame rate and the voice id are decided by the host; the extension only
  // mirrors them. Drift here is silent (wrong-speed audio), so pin both sides.
  const engine = read('host', 'tts_engine.py');

  assert.equal(pythonInt(engine, 'SAMPLE_RATE'), 48_000, 'VieNeu v3 Turbo renders at 48 kHz');
  assert.equal(pythonInt(engine, 'MAX_TEXT'), 20_000, 'per-request text cap stays 20 000 characters');

  const defaultVoice = engine.match(/^DEFAULT_VOICE\s*=\s*"([^"]+)"/mu);
  assert.ok(defaultVoice, 'host/tts_engine.py must define DEFAULT_VOICE');
  assert.equal(
    defaultVoice[1],
    DEFAULT_VOICE_ID,
    'the host default voice and DEFAULTS.voiceId must name the same voice',
  );
});

// ---------------------------------------------------------------------------
// normalisers
// ---------------------------------------------------------------------------

test('voiceOrDefault: accepts any host voice id and only substitutes blank input', () => {
  // The catalogue lives in the user's VieNeu install, so the extension cannot
  // validate ids: a non-empty id is passed through untouched.
  assert.equal(voiceOrDefault(DEFAULT_VOICE_ID), DEFAULT_VOICE_ID);
  assert.equal(voiceOrDefault('Ngọc Linh'), 'Ngọc Linh');
  assert.equal(voiceOrDefault('  Ngọc Linh  '), 'Ngọc Linh', 'ids are trimmed');

  for (const blank of [undefined, null, '', '   ', '\t\n', 42, {}, []]) {
    assert.equal(voiceOrDefault(blank), DEFAULT_VOICE_ID, `blank input ${JSON.stringify(blank)}`);
  }
});

test('clampRate: clamps to 0.5..2 and falls back for invalid input', () => {
  assert.equal(clampRate(1), 1);
  assert.equal(clampRate(0.5), 0.5);
  assert.equal(clampRate(2), 2);
  assert.equal(clampRate(0.4), 0.5);
  assert.equal(clampRate(-3), 0.5);
  assert.equal(clampRate(3), 2);
  assert.equal(clampRate(1.4), 1.4);

  // Strings with numbers are coerced (input[type=range].value is a string).
  assert.equal(clampRate('1.4'), 1.4);
  assert.equal(clampRate('0.25'), 0.5);
  assert.equal(clampRate('5'), 2);

  // Non-numeric input falls back to the default rate.
  for (const bad of [NaN, Infinity, 'abc', undefined, {}]) {
    assert.equal(clampRate(bad), DEFAULTS.rate, `input ${String(bad)} must fall back`);
  }
});

test('clampRate: null / empty string are numeric 0, so they clamp to 0.5 (documented quirk)', () => {
  // Number(null) and Number('') are both 0 - finite, so clampRate() treats them
  // as "slowest" rather than "unset". The popup always writes a slider value and
  // chrome.storage.sync.get(DEFAULTS) fills gaps, so this is unreachable in the
  // shipped flows; pinned so a future change is a deliberate decision.
  assert.equal(clampRate(null), 0.5);
  assert.equal(clampRate(''), 0.5);
  assert.equal(clampRate(0), 0.5);
});

test('engineOrDefault: only the three modes survive, legacy "neural" becomes auto', () => {
  for (const mode of ENGINES) assert.equal(engineOrDefault(mode), mode);

  // Settings written by the Piper build (engine: 'neural') are migrated by
  // background.js, but a stale value must never reach the engine either.
  assert.equal(engineOrDefault('neural'), DEFAULTS.engine);
  assert.equal(engineOrDefault('AUTO'), DEFAULTS.engine, 'matching is case-sensitive');
  for (const bad of [undefined, null, '', 'piper', 0, false, {}]) {
    assert.equal(engineOrDefault(bad), DEFAULTS.engine, `input ${JSON.stringify(bad)}`);
  }
});
