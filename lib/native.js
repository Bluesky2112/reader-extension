// Native messaging host glue - pure helpers only.
//
// The host is a separate Python process (see host/). Everything in this module
// is dependency-free and runs in Node, so the protocol decisions are unit
// testable without a browser or the model.

import { DEFAULT_VOICE_ID } from './constants.js';

/** Registry key / `connectNative()` name. Must match the host manifest `name`. */
export const HOST_NAME = 'com.readaloudlite.host';

/** Bumped when the frame contract changes; the extension refuses anything else. */
export const PROTOCOL = 1;

/** Wall-clock budget for the host to answer a `ping` (ms). */
export const PING_TIMEOUT_MS = 10_000;

/**
 * Host-side tail silence per punctuation class (ms). Mirrors
 * `host/tts_engine.py::tail_pause_ms`; kept here so the rule is documented and
 * testable in JS too (the host is what actually synthesises the silence).
 */
export const TAIL_PAUSE_MS = {
  comma: 150,
  stop: 420,
  newline: 600,
};

const CLOSE_PUNCT = new Set([',', ';', ':', '\u2014', '\u2013']);
const STOP_PUNCT = new Set(['.', '!', '?', '\u2026']);

/** Pause (ms) implied by the last meaningful character of `text`. */
export function tailPauseMs(text) {
  const value = String(text ?? '').replace(/[ \t]+$/u, '');
  if (!value) return 0;
  if (value.endsWith('\n')) return TAIL_PAUSE_MS.newline;
  const last = value[value.length - 1];
  if (STOP_PUNCT.has(last)) return TAIL_PAUSE_MS.stop;
  if (CLOSE_PUNCT.has(last)) return TAIL_PAUSE_MS.comma;
  return 0;
}

/**
 * `true` when an `onDisconnect` reason means "this browser has no usable host"
 * (not installed, wrong registry scope, wrong extension id). Those must not be
 * retried for the rest of the session; a crashed host must be.
 *
 * Only the real Chromium strings qualify - an empty reason is a crash, and a
 * generic substring match (e.g. any message containing "host") would wrongly
 * disable the engine for the whole session.
 */
export function isNativeUnavailableError(message) {
  const text = String(message ?? '');
  if (!text) return false; // empty reason = the host process died, retry
  return /not found|forbidden|native messaging host/i.test(text);
}

/**
 * Normalise a `list_voices` response into the shape the popup renders.
 *
 * Accepts the host payload (`{voices:[{id,label,default,offline}]}`), a bare
 * array, or `{voices: ['Adam bựa', ...]}`. Never throws: a malformed payload
 * degrades to an empty catalogue so the UI can show "host unavailable" instead
 * of crashing the popup.
 */
export function normaliseVoices(payload) {
  const raw = Array.isArray(payload) ? payload : payload?.voices;
  const list = Array.isArray(raw) ? raw : [];

  const voices = [];
  const seen = new Set();
  for (const item of list) {
    const id = typeof item === 'string' ? item.trim() : String(item?.id ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item?.label === 'string' && item.label.trim() ? item.label.trim() : id;
    voices.push({ id, label, offline: item?.offline !== false });
  }

  const flagged = list.find?.((item) => item && typeof item === 'object' && item.default);
  const defaultVoice =
    (typeof payload?.default_voice === 'string' && payload.default_voice) ||
    (flagged && typeof flagged.id === 'string' ? flagged.id : '') ||
    (seen.has(DEFAULT_VOICE_ID) ? DEFAULT_VOICE_ID : voices[0]?.id || DEFAULT_VOICE_ID);

  return { voices, defaultVoice };
}

/** Reconnect backoff schedule (ms) after a host crash. */
export const RECONNECT_DELAYS_MS = [250, 500, 1000, 2000, 4000];

/** True when a host error code means "no audio will ever arrive for this request". */
export function isFatalHostError(code) {
  return [
    'MODEL_MISSING',
    'VOICES_MISSING',
    'LICENSE_REFUSED',
    'SYNTH_FAILED',
    'TOO_LONG',
    'BAD_REQUEST',
    'BAD_FRAME',
    'TIMEOUT',
    'UNKNOWN_TYPE',
  ].includes(String(code ?? ''));
}
