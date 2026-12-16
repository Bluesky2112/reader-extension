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
  // UI/content -> background -> offscreen
  SPEAK: 'tts/speak',
  STOP: 'tts/stop',
  STATUS: 'tts/status',
  WARM: 'tts/warm',
  // voice catalogue of the local VieNeu install (25 voices)
  VOICES: 'tts/voices',
  // offscreen -> background: "my listener is up, please configure me"
  HELLO: 'tts/hello',
  // background -> offscreen: one native host frame relayed verbatim
  NATIVE_FRAME: 'tts/native/frame',
  // offscreen <-> background: the native messaging port lives in the service
  // worker (offscreen documents have no chrome.runtime.connectNative)
  NATIVE_CONNECT: 'tts/native/connect',
  NATIVE_SPEAK: 'tts/native/speak',
  NATIVE_STOP: 'tts/native/stop',
  NATIVE_VOICES: 'tts/native/voices',
  NATIVE_STATUS: 'tts/native/status',
  NATIVE_WARM: 'tts/native/warm',
  // background -> UI/content (broadcast events)
  EVENT: 'tts/event',
};

/**
 * Playback-control message types (kept separate from MSG so the existing
 * service-worker protocol stays untouched and additive).
 */
export const PLAYBACK_MSG = {
  PAUSE: 'tts/pause',
  RESUME: 'tts/resume',
  UPDATE: 'tts/update',
};

/**
 * Global shortcut command ids (manifest `commands` keys). Users can rebind the
 * default Alt+Shift+R/P/S combination in chrome://extensions/shortcuts.
 */
export const COMMANDS = {
  READ_SELECTION: 'read-selection',
  TOGGLE_PAUSE: 'toggle-pause',
  STOP: 'stop',
};

/** Context-menu item ids (the titles live with the creation code in background.js). */
export const MENU_IDS = {
  READ_SELECTION: 'tts-menu-read-selection',
  READ_CLIPBOARD: 'tts-menu-read-clipboard',
  TOGGLE_PAUSE: 'tts-menu-toggle-pause',
  STOP: 'tts-menu-stop',
  EXPORT_SELECTION: 'tts-menu-export-audio',
};

/**
 * Context-menu / shortcut message types (kept separate from MSG so the existing
 * service-worker protocol stays untouched and additive, like PLAYBACK_MSG).
 * - SELECTION: content -> background, whether the sending tab has a selection.
 * - READ_CLIPBOARD: background -> offscreen, read the clipboard text.
 */
export const CONTEXT_MSG = {
  SELECTION: 'tts/selection',
  READ_CLIPBOARD: 'tts/clipboard/read',
};

/**
 * Audio disk-cache messages (TEXT2SPEAK-18), kept separate from MSG so the
 * existing native protocol stays additive. popup -> background only.
 */
export const CACHE_MSG = {
  STATS: 'tts/cache/stats',
  CLEAR: 'tts/cache/clear',
};

/**
 * WAV export messages (TEXT2SPEAK-19), additive like the groups above.
 * - START: content script (or an extension page) -> background, synthesize
 *   `text` through the native host and download one WAV file.
 * - BLOB_START / BLOB_CHUNK / BLOB_COMMIT: background -> offscreen, stream the
 *   finished WAV bytes (base64 chunks) into a Blob and get a `blob:` URL back.
 *   The service worker has no DOM/Blob, and a multi-MB `data:` URL can exceed
 *   Chrome's data-URL IPC limit; the offscreen document builds the Blob and
 *   `URL.createObjectURL()` instead, then `chrome.downloads.download` saves it.
 */
export const EXPORT_MSG = {
  START: 'tts/export',
  BLOB_START: 'tts/export/blob-start',
  BLOB_CHUNK: 'tts/export/blob-chunk',
  BLOB_COMMIT: 'tts/export/blob-commit',
};

/**
 * Engine modes.
 * - `auto`   native VieNeu when the host is installed and warm, otherwise the
 *            operating-system voice starts instantly (the host keeps warming).
 * - `native` always VieNeu; a missing/broken host surfaces an error.
 * - `system` never touch the host at all.
 */
export const ENGINES = ['auto', 'native', 'system'];

/** Default voice of the user's VieNeu install (%APPDATA%\CVSS\voices\voices.json). */
export const DEFAULT_VOICE_ID = 'Adam bựa';

/** Stored settings (chrome.storage.sync) with defaults. */
export const DEFAULTS = {
  isEnabled: true,
  engine: 'auto',
  voiceId: DEFAULT_VOICE_ID,
  // Playback rate. Applied with `AudioBufferSourceNode.playbackRate` for the
  // native engine (slightly shifted pitch) and with `utterance.rate` for the
  // system voice.
  rate: 1.0,
  systemVoiceName: '',
  // Load the model when the browser starts so the first click is instant.
  // Costs ~600-900 MB of RAM while warm (the host is a separate process).
  preload: true,
  // Built-in Vietnamese normalisation before speech (dates, times, %, decimals).
  normalizeSpeech: true,
  // Clean page text before dictionary/normalisation (TEXT2SPEAK-16): strip
  // markdown/emoji/URL/e-mail while keeping punctuation, newlines and numbers.
  cleanText: true,
  // Expand the small built-in Vietnamese abbreviation list (`TP.HCM`, `VD`, ...).
  cleanAbbreviations: true,
  // Custom pronunciation dictionary: array of {find, replace, mode, wholeWord,
  // caseSensitive}. Stored in chrome.storage.sync next to the other settings so
  // the service worker's settings snapshot forwards it to the offscreen
  // document; lib/speech-rules.js keeps it under the sync 8 KB item quota.
  speechDictionary: [],
  // Popup appearance (TEXT2SPEAK-21): readable font size in px (12-20) and
  // light/dark/auto theme (auto follows prefers-color-scheme). Stored in
  // chrome.storage.sync so popup and options stay in sync.
  popupFontSize: 14,
  popupTheme: 'auto',
};

/** Popup appearance bounds/themes (TEXT2SPEAK-21). */
export const POPUP_FONT_LIMITS = Object.freeze({ min: 12, max: 20, step: 1 });
export const POPUP_THEMES = Object.freeze(['light', 'dark', 'auto']);

/** Clamp a popup font size (px) to 12..20; invalid input falls back to the default. */
export function clampPopupFontSize(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return DEFAULTS.popupFontSize;
  if (typeof value === 'string' && !value.trim()) return DEFAULTS.popupFontSize;
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULTS.popupFontSize;
  return Math.min(POPUP_FONT_LIMITS.max, Math.max(POPUP_FONT_LIMITS.min, Math.round(number)));
}

export function popupThemeOrDefault(theme) {
  return POPUP_THEMES.includes(theme) ? theme : DEFAULTS.popupTheme;
}

/**
 * Resolve the concrete popup/options theme. 'auto' follows the system
 * `prefers-color-scheme` flag; explicit light/dark wins.
 */
export function resolvePopupTheme(theme, prefersDark = false) {
  const chosen = popupThemeOrDefault(theme);
  if (chosen === 'light' || chosen === 'dark') return chosen;
  return prefersDark === true ? 'dark' : 'light';
}

/**
 * Punctuation pause lengths for the native host (ms) and the smooth-reading
 * mode (TEXT2SPEAK-14). Kept as their own stored-settings group so DEFAULTS
 * stays the documented core shape; the service worker reads both groups and
 * merges them into the offscreen settings snapshot. Defaults reproduce the
 * historical 150/420/600 ms host behaviour; OS fallback voices ignore these
 * pauses (see docs/native-host.md).
 */
export const PAUSE_DEFAULTS = {
  commaPauseMs: 150,
  sentencePauseMs: 420,
  newlinePauseMs: 600,
  smoothComma: false,
};

/**
 * Allowed ranges for the three punctuation pause settings (ms). Mirrored from
 * host/tts_engine.py's clamp bounds so the popup sliders and the host agree.
 */
export const PAUSE_LIMITS = {
  commaPauseMs: { min: 0, max: 400 },
  sentencePauseMs: { min: 200, max: 800 },
  newlinePauseMs: { min: 200, max: 1000 },
};

/** Vietnamese fallback locale used when no system voice is found. */
export const DEFAULT_LANG = 'vi-VN';

/** Text chunking limits (characters) for the system-voice fallback only. */
export const CHUNK_LIMITS = {
  first: 90,
  max: 220,
};

/**
 * Per-request text cap (characters), mirrored from `MAX_TEXT` in
 * host/tts_engine.py (and host/host.py), which answers `TOO_LONG` and stops the
 * whole read. content.js truncates longer selections to this many characters
 * (it repeats the literal: a content script cannot import this module).
 */
export const MAX_TEXT_LENGTH = 20_000;

/**
 * UI liveness deadline (ms). The host preloads the model, so a cold start
 * should be ~6 s; the host's own first-frame budget (120 s) is the hard guard.
 * content.js repeats this literal (a content script cannot import this module).
 */
export const SPEAK_WATCHDOG_MS = 35_000;

/**
 * WAV export limits (TEXT2SPEAK-19). `maxChars` is the text cap after
 * preprocessing (content.js repeats the literal). `maxBytes` caps the merged
 * PCM/WAV data bytes (the final file is +44 header bytes); `timeoutMs` aborts a
 * hung export job in the background (10 minutes).
 */
export const EXPORT_LIMITS = Object.freeze({
  maxChars: 3000,
  maxBytes: 24 * 1024 * 1024,
  timeoutMs: 10 * 60_000,
});

/** Any host voice id is accepted; an empty/blank id falls back to the default. */
export function voiceOrDefault(voiceId) {
  const value = typeof voiceId === 'string' ? voiceId.trim() : '';
  return value || DEFAULT_VOICE_ID;
}

export function clampRate(rate) {
  const value = Number(rate);
  if (!Number.isFinite(value)) return DEFAULTS.rate;
  return Math.min(2, Math.max(0.5, value));
}

export function engineOrDefault(engine) {
  return ENGINES.includes(engine) ? engine : DEFAULTS.engine;
}

/**
 * Clamp one pause setting to its documented range (ms). Invalid input falls
 * back to the historical default, and non-finite/boolean/null values are
 * rejected rather than coerced. Values are rounded to whole milliseconds.
 */
export function clampPause(value, key) {
  const limits = PAUSE_LIMITS[key];
  const fallback = PAUSE_DEFAULTS[key];
  if (!limits || typeof fallback !== 'number') return 0;
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') {
    return fallback;
  }
  if (typeof value === 'string' && !value.trim()) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(limits.max, Math.max(limits.min, Math.round(number)));
}

/**
 * Host version handshake (TEXT2SPEAK-17).
 *
 * The host reports `host_version` (and `host_build`) in its `pong` reply and in
 * every `status` frame. The protocol stays 1 and the new fields are additive,
 * so an older extension ignores them and a newer extension still works against
 * an old host that sends neither field (that host is simply reported as
 * missing/outdated and the user is told to run scripts/update-host.ps1).
 */
export const MIN_HOST_VERSION = '1.1.0';
export const EXPECTED_HOST_VERSION = MIN_HOST_VERSION;

/**
 * Parse a `MAJOR.MINOR.PATCH` version (optional leading `v` and `-`/`+`
 * suffix). Returns `[major, minor, patch]` or `null` when invalid.
 */
export function parseHostVersion(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/^v/iu, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/u.exec(text);
  if (!match) return null;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (parts.some((part) => !Number.isSafeInteger(part))) return null;
  return parts;
}

/** Compare two version strings (or parsed tuples). `null` when unparseable. */
export function compareHostVersions(left, right) {
  const a = Array.isArray(left) ? left : parseHostVersion(left);
  const b = Array.isArray(right) ? right : parseHostVersion(right);
  if (!a || !b || a.length !== 3 || b.length !== 3) return null;
  if (a.some((part) => !Number.isSafeInteger(part)) || b.some((part) => !Number.isSafeInteger(part))) {
    return null;
  }
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

/**
 * Evaluate a reported host version against the required minimum.
 * Returns `{ status, hostVersion, expectedVersion, outdated }` where `status`
 * is `ok` | `outdated` | `missing` | `invalid`.
 */
export function evaluateHostVersion(hostVersion, expectedVersion = MIN_HOST_VERSION) {
  const expected =
    typeof expectedVersion === 'string' && parseHostVersion(expectedVersion)
      ? expectedVersion
      : EXPECTED_HOST_VERSION;
  const text = typeof hostVersion === 'string' ? hostVersion.trim() : '';
  if (!text) {
    return { status: 'missing', hostVersion: '', expectedVersion: expected, outdated: true };
  }
  const compared = compareHostVersions(text, expected);
  if (compared === null) {
    return { status: 'invalid', hostVersion: text, expectedVersion: expected, outdated: true };
  }
  return {
    status: compared < 0 ? 'outdated' : 'ok',
    hostVersion: text,
    expectedVersion: expected,
    outdated: compared < 0,
  };
}

/**
 * Build the host `options` object for a `speak` frame from a settings snapshot.
 * Missing/invalid fields fall back to the defaults so an old/partial settings
 * object stays backward compatible.
 */
export function speechOptionsFrom(settings) {
  const source = settings && typeof settings === 'object' ? settings : {};
  return {
    commaPauseMs: clampPause(source.commaPauseMs, 'commaPauseMs'),
    sentencePauseMs: clampPause(source.sentencePauseMs, 'sentencePauseMs'),
    newlinePauseMs: clampPause(source.newlinePauseMs, 'newlinePauseMs'),
    smoothComma: source.smoothComma === true,
  };
}
