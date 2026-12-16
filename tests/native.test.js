// Unit tests for lib/native.js - the dependency-free half of the native
// messaging bridge - plus the wire contract it is written against.
//
// lib/native.js deliberately contains no socket code: the actual framing lives
// in host/host.py (Python) and the browser does the transport. So the framing
// half of this file checks the host source statically (no Python process, no
// network, deterministic) and the JS half exercises the real exported helpers.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { DEFAULT_VOICE_ID } from '../lib/constants.js';
import {
  HOST_NAME,
  PROTOCOL,
  PING_TIMEOUT_MS,
  TAIL_PAUSE_MS,
  tailPauseMs,
  isNativeUnavailableError,
  normaliseVoices,
  RECONNECT_DELAYS_MS,
  isFatalHostError,
} from '../lib/native.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');

const HOST = read('host', 'host.py');
const ENGINE = read('host', 'tts_engine.py');

/** Reads `NAME = 256 * 1024  # comment` / `NAME = 48_000` from Python source. */
const pythonInt = (source, name) => {
  const match = source.match(new RegExp(`^${name}\\s*=\\s*([0-9_*\\s]+?)\\s*(?:#.*)?$`, 'mu'));
  assert.ok(match, `host source must define ${name}`);
  return match[1]
    .split('*')
    .map((part) => Number(part.trim().replace(/_/gu, '')))
    .reduce((product, value) => product * value, 1);
};

// ---------------------------------------------------------------------------
// identifiers
// ---------------------------------------------------------------------------

test('HOST_NAME: a valid native-messaging name that install.ps1 registers', () => {
  // Chromium only accepts lowercase letters, digits, underscores and dots in a
  // native messaging host name; it is also the registry key name.
  assert.equal(HOST_NAME, 'com.readaloudlite.host');
  assert.match(HOST_NAME, /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/u, 'invalid native messaging host name');

  const install = read('host', 'install.ps1');
  assert.match(
    install,
    new RegExp(`\\$HostName\\s*=\\s*['"]${HOST_NAME.replace(/\./gu, '\\.')}['"]`, 'u'),
    'install.ps1 must register the same host name lib/native.js connects to',
  );
});

test('PROTOCOL: the extension and the host agree on protocol 1', () => {
  assert.equal(PROTOCOL, 1);
  assert.equal(pythonInt(HOST, 'PROTOCOL'), PROTOCOL, 'host/host.py PROTOCOL must match lib/native.js');

  // A mismatched host must be refused (an old install must not half-work).
  const offscreen = read('offscreen.js');
  assert.match(offscreen, /message\.protocol\s*!==\s*PROTOCOL/u, 'offscreen.js must reject a protocol mismatch');
});

test('PING_TIMEOUT_MS and RECONNECT_DELAYS_MS: bounded, increasing budget', () => {
  assert.equal(PING_TIMEOUT_MS, 10_000);

  assert.ok(Array.isArray(RECONNECT_DELAYS_MS));
  // The documented schedule (docs/native-host-packaging.md §3): 5 tries, ~7.75 s.
  assert.deepEqual(RECONNECT_DELAYS_MS, [250, 500, 1000, 2000, 4000]);
  assert.ok(RECONNECT_DELAYS_MS.length >= 3, 'a single retry would give up too early');
  let previous = 0;
  for (const delay of RECONNECT_DELAYS_MS) {
    assert.ok(Number.isFinite(delay) && delay > 0, `bad backoff ${delay}`);
    assert.ok(delay > previous, `backoff must grow: ${RECONNECT_DELAYS_MS.join(', ')}`);
    previous = delay;
  }
});

// ---------------------------------------------------------------------------
// tail pauses (mirrors host/tts_engine.py)
// ---------------------------------------------------------------------------

test('TAIL_PAUSE_MS mirrors the host pause constants', () => {
  assert.deepEqual(TAIL_PAUSE_MS, { comma: 150, stop: 420, newline: 600 });
  assert.equal(pythonInt(ENGINE, 'PAUSE_COMMA'), TAIL_PAUSE_MS.comma);
  assert.equal(pythonInt(ENGINE, 'PAUSE_STOP'), TAIL_PAUSE_MS.stop);
  assert.equal(pythonInt(ENGINE, 'PAUSE_NEWLINE'), TAIL_PAUSE_MS.newline);
});

test('tailPauseMs: punctuation classes, trailing whitespace and empty input', () => {
  const cases = [
    ['', 0],
    ['   ', 0],
    ['một hai ba', 0],
    ['a,', TAIL_PAUSE_MS.comma],
    ['a;', TAIL_PAUSE_MS.comma],
    ['a:', TAIL_PAUSE_MS.comma],
    ['a\u2014', TAIL_PAUSE_MS.comma], // em dash
    ['a\u2013', TAIL_PAUSE_MS.comma], // en dash
    ['a.', TAIL_PAUSE_MS.stop],
    ['a!', TAIL_PAUSE_MS.stop],
    ['a?', TAIL_PAUSE_MS.stop],
    ['a\u2026', TAIL_PAUSE_MS.stop], // ellipsis
    ['dòng\n', TAIL_PAUSE_MS.newline],
    ['a.\n', TAIL_PAUSE_MS.newline], // a newline outranks the full stop
    ['a.  ', TAIL_PAUSE_MS.stop], // trailing spaces are ignored
    ['a.\t', TAIL_PAUSE_MS.stop],
  ];

  for (const [text, expected] of cases) {
    assert.equal(tailPauseMs(text), expected, `tailPauseMs(${JSON.stringify(text)})`);
  }

  // Defensive: missing input must not throw.
  assert.equal(tailPauseMs(null), 0);
  assert.equal(tailPauseMs(undefined), 0);
});

// ---------------------------------------------------------------------------
// disconnect classification
// ---------------------------------------------------------------------------

test('isNativeUnavailableError: only "host is not installed" disables the engine', () => {
  // Strings Chromium actually produces when the registry entry / manifest is
  // missing or the extension id is not in allowed_origins.
  for (const text of [
    'Specified native messaging host not found.',
    'Access to the specified native messaging host is forbidden.',
    'Native messaging host not found.',
  ]) {
    assert.equal(isNativeUnavailableError(text), true, `should be permanent: ${text}`);
  }

  // A crashed host must be retried: giving up would disable the engine for the
  // rest of the session after one bad sentence.
  for (const text of ['', 'Native host has exited.', 'The message port closed before a response was received.', 'host crashed']) {
    assert.equal(isNativeUnavailableError(text), false, `should be retryable: ${JSON.stringify(text)}`);
  }

  assert.equal(isNativeUnavailableError(undefined), false);
  assert.equal(isNativeUnavailableError(null), false);
});

test('isFatalHostError: every error code the host can send is classified', () => {
  const fatal = [
    'MODEL_MISSING',
    'VOICES_MISSING',
    'LICENSE_REFUSED',
    'SYNTH_FAILED',
    'TOO_LONG',
    'BAD_REQUEST',
    'BAD_FRAME',
    'TIMEOUT',
    'UNKNOWN_TYPE',
  ];
  for (const code of fatal) assert.equal(isFatalHostError(code), true, `${code} must be fatal`);

  // A stop we asked for, and a request a newer speak superseded, are not errors.
  for (const code of ['CANCELLED', 'SUPERSEDED', '', 'cancelled', undefined, null, 'WHATEVER']) {
    assert.equal(isFatalHostError(code), false, `${JSON.stringify(code)} must not be fatal`);
  }
});

// ---------------------------------------------------------------------------
// voice catalogue
// ---------------------------------------------------------------------------

test('normaliseVoices: the host payload shape is what the popup renders', () => {
  const { voices, defaultVoice } = normaliseVoices({
    ok: true,
    sample_rate: 48_000,
    default_voice: 'Adam bựa',
    voices: [
      { id: 'Adam bựa', label: 'Adam (nam)', default: true, offline: true },
      { id: 'Ngọc Linh', label: 'Ngọc Linh (nữ)' },
      { id: 'Minh Khang' },
    ],
  });

  assert.deepEqual(voices, [
    { id: 'Adam bựa', label: 'Adam (nam)', offline: true },
    { id: 'Ngọc Linh', label: 'Ngọc Linh (nữ)', offline: true },
    // A voice without a label is shown by its id, and is offline unless flagged.
    { id: 'Minh Khang', label: 'Minh Khang', offline: true },
  ]);
  assert.equal(defaultVoice, 'Adam bựa');
});

test('normaliseVoices: accepts a bare array and a plain string list', () => {
  const bare = normaliseVoices([{ id: 'A' }, { id: 'B' }]);
  assert.deepEqual(bare.voices.map((voice) => voice.id), ['A', 'B']);
  assert.equal(bare.defaultVoice, 'A', 'without a preference the first voice wins');

  const strings = normaliseVoices({ voices: [DEFAULT_VOICE_ID, 'B'] });
  assert.deepEqual(strings.voices.map((voice) => voice.id), [DEFAULT_VOICE_ID, 'B']);
  assert.equal(strings.defaultVoice, DEFAULT_VOICE_ID);

  const plain = normaliseVoices(['A', 'B']);
  assert.deepEqual(plain.voices.map((voice) => voice.id), ['A', 'B']);
  assert.equal(plain.defaultVoice, 'A');
});

test('normaliseVoices: drops blank ids and duplicates, keeps offline:false', () => {
  const { voices } = normaliseVoices({
    voices: ['A', 'A', '  A  ', '', '   ', null, 42, {}, { id: '  ' }, { id: 'B', offline: false }],
  });

  assert.deepEqual(voices, [
    { id: 'A', label: 'A', offline: true },
    { id: 'B', label: 'B', offline: false },
  ]);
});

test('normaliseVoices: default voice precedence and malformed payloads', () => {
  // 1. explicit default_voice on the payload
  assert.equal(normaliseVoices({ voices: [{ id: 'A' }, { id: 'B' }], default_voice: 'B' }).defaultVoice, 'B');
  // 2. a voice flagged `default: true`
  assert.equal(normaliseVoices({ voices: [{ id: 'A' }, { id: 'B', default: true }] }).defaultVoice, 'B');
  // 3. the documented default voice, whenever the host lists it
  assert.equal(normaliseVoices({ voices: [{ id: 'A' }, { id: DEFAULT_VOICE_ID }] }).defaultVoice, DEFAULT_VOICE_ID);
  // 4. the first voice, then the constant for an empty catalogue
  assert.equal(normaliseVoices({ voices: [{ id: 'A' }] }).defaultVoice, 'A');
  assert.equal(normaliseVoices({ voices: [] }).defaultVoice, DEFAULT_VOICE_ID);

  // Never throws: a broken payload must degrade to "host unavailable", not
  // crash the popup.
  for (const payload of [undefined, null, {}, { voices: 'nope' }, { voices: 7 }, 0, 'x', true]) {
    assert.deepEqual(
      normaliseVoices(payload),
      { voices: [], defaultVoice: DEFAULT_VOICE_ID },
      `payload ${JSON.stringify(payload)} must degrade to an empty catalogue`,
    );
  }
});

// ---------------------------------------------------------------------------
// wire contract (host/host.py) - framing, frame shape, done, errors, size cap
// ---------------------------------------------------------------------------

test('framing: 4-byte little-endian length prefix + UTF-8 JSON, both directions', () => {
  // Read: one uint32 LE header, then exactly that many bytes of JSON.
  assert.match(HOST, /struct\.unpack\(\s*['"]<I['"]\s*,\s*head\s*\)/u, 'read_frame must unpack a 4-byte LE uint32');
  assert.match(HOST, /head\s*=\s*stream\.read\(\s*4\s*\)/u, 'read_frame must read a 4-byte header');
  assert.match(HOST, /payload\s*=\s*stream\.read\(\s*length\s*\)/u, 'read_frame must read `length` payload bytes');
  assert.match(HOST, /json\.loads\(\s*payload\.decode\(\s*['"]utf-8['"]\s*\)\s*\)/u, 'frames are UTF-8 JSON');

  // Write: uint32 LE header then the JSON bytes.
  assert.match(HOST, /struct\.pack\(\s*['"]<I['"]\s*,\s*len\(\s*data\s*\)\s*\)/u, 'Writer.send must prefix 4 LE bytes');

  // A zero-length header means the browser closed the port -> exit cleanly.
  assert.match(HOST, /if\s+length\s*===\s*0\s*:\s*\n\s*return\s+None|if\s+length\s*==\s*0:\s*\n\s*return\s+None/u, 'length 0 must be EOF');
  assert.match(HOST, /if\s+message\s+is\s+None:/u, 'main() must treat None as EOF');
});

test('framing: truncated headers and payloads are rejected', () => {
  assert.match(HOST, /len\(\s*head\s*\)\s*<\s*4/u, 'a short header must be an error');
  assert.match(HOST, /len\(\s*payload\s*\)\s*<\s*length/u, 'a short payload must be an error');
  assert.match(HOST, /["']BAD_FRAME["']/u, 'a bad frame must answer with the BAD_FRAME error code');
});

test('size cap: browser->host and host->browser frames stay under Chrome 1 MB', () => {
  const maxInbound = pythonInt(HOST, 'MAX_INBOUND');
  const maxOutbound = pythonInt(HOST, 'MAX_OUTBOUND');

  assert.ok(maxInbound > 0 && maxOutbound > 0);
  assert.ok(maxOutbound < 1024 * 1024, `outbound cap must stay below Chrome's 1 MB frame limit (got ${maxOutbound})`);

  // Available RAM per frame is the *JSON* size; base64 inflates the WAV by 4/3.
  // FRAME_SAFE_B64 caps the base64 string, so the WAV it carries is 3/4 of it.
  const frameSafeB64 = pythonInt(ENGINE, 'FRAME_SAFE_B64');
  assert.ok(frameSafeB64 > 0);
  assert.ok(
    frameSafeB64 < maxOutbound,
    `the audio cap (${frameSafeB64} base64 chars) must fit in the outbound cap (${maxOutbound})`,
  );
  assert.ok(Math.ceil((frameSafeB64 * 3) / 4) >= 400_000, 'the per-frame WAV budget must be usable, not tiny');

  // Inbound overflow and outbound overflow must both be handled, not truncated.
  assert.match(HOST, /length\s*>\s*MAX_INBOUND/u, 'read_frame must refuse an oversized inbound frame');
  assert.match(HOST, /len\(\s*data\s*\)\s*>\s*MAX_OUTBOUND/u, 'Writer.send must refuse an oversized outbound frame');
});

test('audio frame shape: {ok, request_id, seq, final, sample_rate, duration_ms, audio_b64}', () => {
  const at = HOST.indexOf('def _send_audio');
  assert.ok(at >= 0, 'host/host.py must define _send_audio()');
  const body = HOST.slice(at, HOST.indexOf('with job.lock', at));
  assert.ok(body.length > 0, 'could not isolate the audio payload');

  for (const key of ['ok', 'request_id', 'seq', 'final', 'sample_rate', 'duration_ms', 'audio_b64']) {
    assert.match(body, new RegExp(`["']${key}["']\\s*:`, 'u'), `audio frame is missing "${key}"`);
  }
  assert.match(body, /"seq":\s*job\.seq/u, 'seq must be the monotonically increasing job counter');
  assert.match(body, /"final":\s*final/u, 'the last frame of a passage must set final:true');
  assert.match(body, /"sample_rate":\s*SAMPLE_RATE/u, 'frames must advertise the engine sample rate');
  assert.match(body, /base64\.b64encode\(wav\)/u, 'audio_b64 must be the base64 WAV payload');
  assert.match(body, /"duration_ms":\s*int\(round\(/u, 'duration_ms must be derived from the WAV length');

  // 48 kHz end to end (extension docs, host constant, frame key).
  assert.equal(pythonInt(ENGINE, 'SAMPLE_RATE'), 48_000);

  // The extension consumes exactly these fields.
  const offscreen = read('offscreen.js');
  for (const field of ['audio_b64', 'seq', 'done']) {
    assert.match(offscreen, new RegExp(`\\b${field}\\b`, 'u'), `offscreen.js must consume "${field}"`);
  }
});

test('done + error frames: terminal frames carry the same request_id', () => {
  // A successful passage ends with one `done` frame (no audio).
  assert.match(
    HOST,
    /\{\s*["']ok["']\s*:\s*True\s*,\s*["']request_id["']\s*:\s*job\.request_id\s*,\s*["']done["']\s*:\s*True\s*\}/u,
    'a finished passage must send {ok:true, request_id, done:true}',
  );

  // Errors are {ok:false, request_id, error:{code, message}} - never a bare string.
  const at = HOST.indexOf('def error_frame');
  assert.ok(at >= 0, 'host/host.py must define error_frame()');
  const body = HOST.slice(at, at + 400);
  assert.match(body, /["']ok["']\s*:\s*False/u);
  assert.match(body, /["']request_id["']\s*:\s*request_id/u);
  assert.match(body, /["']error["']\s*:\s*\{\s*["']code["']\s*:\s*code\s*,\s*["']message["']\s*:\s*message\s*\}/u);

  // Every code the host can emit is either classified as fatal by lib/native.js
  // or is a cancellation the extension requested.
  const codes = new Set(
    [...HOST.matchAll(/error_frame\(\s*[^,]+,\s*["']([A-Z_]+)["']/gu), ...ENGINE.matchAll(/EngineError\(\s*["']([A-Z_]+)["']/gu)].map(
      (match) => match[1],
    ),
  );
  assert.ok(codes.size >= 5, `expected to find the host error codes, got ${[...codes].join(', ')}`);
  for (const code of codes) {
    assert.ok(
      isFatalHostError(code) || code === 'CANCELLED',
      `host code ${code} is neither fatal (lib/native.js) nor a cancellation`,
    );
  }
});

test('request types: everything the extension posts is handled by the host', () => {
  const supported = HOST.match(/SUPPORTED_TYPES\s*=\s*\(([^)]*)\)/u);
  assert.ok(supported, 'host/host.py must declare SUPPORTED_TYPES');
  const types = new Set([...supported[1].matchAll(/["']([a-z_]+)["']/gu)].map((match) => match[1]));

  assert.deepEqual(
    [...types].sort(),
    ['cache_stats', 'clear_cache', 'list_voices', 'ping', 'speak', 'status', 'stop', 'warm'],
  );

  // The port lives in the service worker (offscreen documents have no
  // connectNative), so the eight frames it posts are asserted across the two
  // modules that own the relay.
  const transport = `${read('background.js')}\n${read('offscreen.js')}`;
  for (const type of types) {
    assert.match(
      transport,
      new RegExp(`type:\\s*['"]${type}['"]`, 'u'),
      `no module sends {type:'${type}'} that the host handles`,
    );
  }
  assert.match(read('offscreen.js'), /case MSG\.STATUS:/u, 'offscreen.js must answer MSG.STATUS');
});

// ---------------------------------------------------------------------------
// reconnect policy is implemented where the port lives
// ---------------------------------------------------------------------------

test('the native port owner keeps the bounded reconnect and resets only on a frame', () => {
  // The port lives in exactly one module. Chromium exposes connectNative to the
  // service worker and extension pages but not to offscreen documents, so the
  // policy is asserted wherever the owner is - never hardcoded to a filename.
  const owners = [
    ['background.js', read('background.js')],
    ['offscreen.js', read('offscreen.js')],
  ].filter(([, source]) => /chrome\.runtime\.connectNative\s*\(/u.test(source));

  assert.equal(owners.length, 1, 'exactly one module may open the native port');
  const [name, source] = owners[0];

  assert.match(source, /native\.attempts\s*>=\s*RECONNECT_DELAYS_MS\.length/u, `${name}: the backoff must be bounded`);
  assert.match(source, /RECONNECT_DELAYS_MS\[\s*native\.attempts\s*\]/u, `${name}: the delay must come from the schedule`);

  // Regression: resetting `attempts` inside the port constructor made the
  // backoff infinite (every retry looked like attempt #0).
  const connectAt = source.search(/function (?:ensurePort|connectHost)\s*\(/u);
  assert.ok(connectAt >= 0, `${name}: must define the port constructor`);
  const nextFunction = source.indexOf('\nfunction ', connectAt + 10);
  const connectBody = source.slice(connectAt, nextFunction > 0 ? nextFunction : connectAt + 1_500);
  assert.doesNotMatch(connectBody, /native\.attempts\s*=\s*0/u, `${name}: connecting must not reset the retry budget`);

  const frameAt = source.search(/function (?:onHostFrame|onHostMessage)\s*\(/u);
  assert.ok(frameAt >= 0, `${name}: must define the host frame handler`);
  const frameBody = source.slice(frameAt, frameAt + 600);
  assert.match(frameBody, /native\.attempts\s*=\s*0/u, `${name}: a reply from the host must reset the retry budget`);
});
