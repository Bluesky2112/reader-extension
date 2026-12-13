// Shared constants for the Read Aloud Lite extension.
// Loaded by the service worker, the offscreen document, the popup and the tests.

/** Message targets. Every runtime message carries one so listeners can ignore the rest. */
export const TARGET = {
  BACKGROUND: 'background',
  OFFSCREEN: 'offscreen',
  UI: 'ui',
};

/** Runtime message types. */
export const MSG = {
  // UI/content -> background
  SPEAK: 'tts/speak',
  STOP: 'tts/stop',
  STATUS: 'tts/status',
  WARM: 'tts/warm',
  MODEL_DOWNLOAD: 'tts/model/download',
  MODEL_REMOVE: 'tts/model/remove',
  // offscreen -> background: "my listener is up, please configure me"
  HELLO: 'tts/hello',
  // background -> UI/content (broadcast events)
  EVENT: 'tts/event',
};

/** Stored settings (chrome.storage.sync) with defaults. */
export const DEFAULTS = {
  isEnabled: true,
  // 'auto'   - neural voice when it is already warm, otherwise the OS voice starts instantly
  // 'neural' - always wait for the on-device neural voice (downloads the model if needed)
  // 'system' - always use the operating system's Web Speech voice
  engine: 'auto',
  voiceId: 'vi_VN-vais1000-medium',
  rate: 1.0,
  systemVoiceName: '',
};

/** Vietnamese fallback locale used when no system voice is found. */
export const DEFAULT_LANG = 'vi-VN';

/**
 * On-device Piper (VITS) voices available for Vietnamese.
 * `path` is relative to a Hugging Face `piper-voices` mirror.
 * Sizes are the real `Content-Length` of the .onnx file (used for progress when
 * the CDN does not advertise one).
 *
 * Only voices whose symbol table covers Vietnamese tones are shipped: the
 * VIVOS `x_low` voice has no tone digits or combining marks in its
 * `phoneme_id_map`, so it reads Vietnamese without tones (all words flat).
 */
export const PIPER_VOICES = {
  'vi_VN-vais1000-medium': {
    label: 'VAIS 1000 - nữ, tự nhiên (khuyên dùng)',
    short: 'VAIS 1000',
    path: 'vi/vi_VN/vais1000/medium/vi_VN-vais1000-medium.onnx',
    bytes: 63221984,
    sampleRate: 22050,
    note: 'Giọng neural tiếng Việt đầy đủ thanh điệu (~63 MB, tải một lần).',
  },
};

/**
 * Model source. A single, pinned repository: a "fallback mirror" was removed
 * because `diffusionstudio/piper-voices` serves a *different* artifact for the
 * same path (63,201,294 B vs 63,221,984 B, different config), so a fallback
 * could silently install a mismatched model/config pair.
 */
export const HF_MIRRORS = ['https://huggingface.co/rhasspy/piper-voices/resolve/main'];

/** Text chunking limits (characters) used to start audio as early as possible. */
export const CHUNK_LIMITS = {
  first: 90,
  max: 220,
};

/** How many synthesis jobs may run ahead of playback. */
export const SYNTH_PIPELINE_DEPTH = 2;

/**
 * Hardening deadlines (ms). Without them a crashed worker or a stalled download
 * leaves the UI waiting forever with no audio and no error.
 */
export const DOWNLOAD_HEADERS_MS = 30_000; // wait for the response headers
export const DOWNLOAD_STALL_MS = 60_000; // abort when no body bytes arrive
export const SESSION_TIMEOUT_MS = 60_000; // ort.InferenceSession.create
// A whole voice init. Download progress re-arms this deadline, so it is only the
// no-progress backstop: a retry against a dead worker must not feel frozen.
export const INIT_TOTAL_MS = 180_000;
// UI liveness while reading. Must stay above DOWNLOAD_HEADERS_MS: the first body
// bytes of a 63 MB download can legitimately arrive only after 30 s of headers,
// and nothing is audible before that. content.js repeats this literal (a content
// script cannot import this module).
export const SPEAK_WATCHDOG_MS = 35_000;
export const RESET_TIMEOUT_MS = 2_000; // worker 'reset-done' acknowledgement

export function voiceOrDefault(voiceId) {
  return PIPER_VOICES[voiceId] ? voiceId : DEFAULTS.voiceId;
}

export function clampRate(rate) {
  const value = Number(rate);
  if (!Number.isFinite(value)) return DEFAULTS.rate;
  return Math.min(2, Math.max(0.5, value));
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
}
