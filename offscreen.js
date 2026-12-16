// Offscreen document: the audio half of the engine.
//
// MV3 offscreen documents expose only `chrome.runtime` - in particular they do
// NOT expose the native-messaging API (verified on Edge 159: `connectNative` is
// `undefined` here and a function in background.js). So this document owns the
// AudioContext, the playback queue, the `seq` inbox, the WAV decoding and the
// OS-voice fallback, while the service worker owns the native messaging port.
// Every host frame arrives here as a NATIVE_FRAME runtime message.
//
// Latency strategy ("bấm là đọc ngay"):
//   * the host port and the model are warmed at browser start (background.js),
//     so the first click finds a loaded model;
//   * the host streams one WAV per sentence and playback starts on the first
//     frame - nothing waits for the whole passage;
//   * when the host is missing, cold or broken the operating-system voice takes
//     over immediately (engine `auto`), and the host keeps warming behind it.

import {
  CONTEXT_MSG,
  DEFAULT_LANG,
  DEFAULTS,
  EXPECTED_HOST_VERSION,
  EXPORT_MSG,
  MSG,
  PLAYBACK_MSG,
  TARGET,
  clampRate,
  engineOrDefault,
  evaluateHostVersion,
  speechOptionsFrom,
  voiceOrDefault,
} from './lib/constants.js';
import { PlaybackController, PLAYBACK_STATES, SpeechPlayer, SystemSpeaker } from './lib/playback.js';
import { chunkForSpeech } from './lib/text.js';
import { cleanText } from './lib/clean-text.js';
import { prepareSpeechText } from './lib/speech-rules.js';
import { settingsFromStorage } from './lib/settings.js';
import { PROTOCOL, normaliseVoices } from './lib/native.js';
import { WAV_MIME, base64ToBytes } from './lib/wav.js';

// Chrome closes an idle offscreen document after ~30 s, which is harmless: the
// service worker keeps the native port - and therefore the host and its
// 600-900 MB - alive (measured on Edge 159: 35 s idle, `offscreen=0`, no stdin
// EOF and no model reload; the next read's `first_frame` was 0.66-0.91 s). The
// 0.00001-gain tone below is opportunistic/legacy: measured, it does NOT hold
// this document open and it does not hold the host - the native port does. A
// fresh document is created on the next read and finds the host warm.

const state = {
  active: null,
  engine: 'system',
};

let lastSettings = { ...DEFAULTS };

const native = {
  state: 'idle', // idle | connecting | warming | ready | unavailable
  protocol: null,
  lastError: null,
  unavailable: false,
  voiceCache: null, // {voices, defaultVoice}
  modelLoaded: false,
  hostVersion: null,
  hostBuild: null,
};

let audioContext = null;
let player = null;
let keepAlive = null;
let aliveTimer = null;

// Engine-agnostic pause/resume state. Native freezes/resumes the AudioContext
// (queue and audio clock in place); the OS voice freezes/resumes speechSynthesis.
const playback = new PlaybackController({
  suspendAudio: async () => {
    if (player) await player.pause();
    else await suspendPlaybackContext();
  },
  resumeAudio: async () => {
    if (player) await player.resume();
    else await resumePlaybackContext();
  },
  pauseSpeech: () => {
    state.active?.speaker?.pause?.();
  },
  resumeSpeech: () => {
    state.active?.speaker?.resume?.();
  },
});

function emitPlayback(active = state.active) {
  if (!active) return;
  emit('playback', {
    ...playback.snapshot(),
    engine: playback.engine || active.engine,
    id: active.id,
    tabId: active.tabId,
  });
}

// ---------------------------------------------------------------------------
// Messaging helpers
// ---------------------------------------------------------------------------

function emit(type, detail = {}) {
  chrome.runtime
    .sendMessage({ target: TARGET.BACKGROUND, type: MSG.EVENT, event: { type, ...detail } })
    .catch(() => {});
}

// ---------------------------------------------------------------------------
// WAV export Blob staging (TEXT2SPEAK-19)
// ---------------------------------------------------------------------------
//
// The service worker has no DOM/Blob and Chrome's data-URL path is limited
// (~2 MB IPC), which is too small for a real multi-MB WAV. The worker streams
// the finished WAV as base64 chunks to this offscreen document, which
// assembles them into a Blob and returns a `blob:` URL for
// chrome.downloads.download. The URL is revoked after 60 s.

const exportBlobs = new Map();
const BLOB_URL_TTL_MS = 60_000;
const BLOB_MAX_ENTRIES = 4;

function exportBlobId(message) {
  return typeof message?.id === 'string' ? message.id.trim() : '';
}

/** Open a staging buffer for one export. `{ok:true}` or `{ok:false, error}`. */
function startExportBlob(message, store = exportBlobs) {
  const id = exportBlobId(message);
  if (!id) return { ok: false, error: 'Thiếu mã bộ đệm WAV.' };
  if (!store || typeof store.get !== 'function') {
    return { ok: false, error: 'Bộ đệm WAV không khả dụng.' };
  }
  if (store.has(id)) return { ok: false, error: 'Bộ đệm WAV đã tồn tại.' };
  const maxEntries = typeof BLOB_MAX_ENTRIES === 'number' ? BLOB_MAX_ENTRIES : 4;
  if (typeof store.size === 'number' && store.size >= maxEntries) {
    return { ok: false, error: 'Quá nhiều bộ đệm WAV đang mở.' };
  }
  store.set(id, { parts: [], bytes: 0 });
  return { ok: true };
}

/** Append one base64 PCM/WAV chunk to an open buffer. */
function appendExportBlobChunk(message, store = exportBlobs) {
  const id = exportBlobId(message);
  const entry = id && store && typeof store.get === 'function' ? store.get(id) : null;
  if (!entry) return { ok: false, error: 'Không tìm thấy bộ đệm WAV.' };
  let chunk;
  try {
    chunk = base64ToBytes(String(message?.bytes_b64 ?? ''));
  } catch {
    return { ok: false, error: 'Dữ liệu WAV không hợp lệ.' };
  }
  entry.parts.push(chunk);
  entry.bytes += chunk.length;
  return { ok: true, bytes: entry.bytes };
}

/** Close an open buffer, build a Blob and return its `blob:` URL (revoked after 60 s). */
function commitExportBlob(message, store = exportBlobs) {
  const id = exportBlobId(message);
  const entry = id && store && typeof store.get === 'function' ? store.get(id) : null;
  if (!entry) return { ok: false, error: 'Không tìm thấy bộ đệm WAV.' };
  if (typeof store.delete === 'function') store.delete(id);
  if (!entry.bytes || !Array.isArray(entry.parts) || entry.parts.length === 0) {
    return { ok: false, error: 'Không có dữ liệu WAV để tạo tệp.' };
  }
  try {
    const blob = new Blob(entry.parts, { type: WAV_MIME });
    const url = URL.createObjectURL(blob);
    const ttl = typeof BLOB_URL_TTL_MS === 'number' ? BLOB_URL_TTL_MS : 60_000;
    const timer = setTimeout(() => {
      try {
        URL.revokeObjectURL?.(url);
      } catch {
        // already revoked or the document went away
      }
    }, ttl);
    timer?.unref?.();
    return { ok: true, url, bytes: entry.bytes };
  } catch {
    return { ok: false, error: 'Không tạo được tệp WAV.' };
  }
}

// MV3 offscreen documents get only `chrome.runtime` (no `chrome.storage`), so
// the service worker - the settings owner - attaches a `settings` snapshot to
// every message that needs one.
function settingsFrom(message) {
  // Normalise the worker's snapshot through the same settings contract as the
  // options page/background (legacy values, defaults, clamped ranges).
  return settingsFromStorage(message?.settings || {});
}

const newId = () => (globalThis.crypto?.randomUUID?.() || `r${Date.now()}${Math.random()}`);

// ---------------------------------------------------------------------------
// Background relay (the native port lives in the service worker)
// ---------------------------------------------------------------------------

function sendToBackground(payload) {
  return chrome.runtime.sendMessage({ target: TARGET.BACKGROUND, ...payload });
}

/**
 * Resolve `fallback` when `promise` does not settle in time (or rejects). The
 * background may be waking up, and a read must never hang on a message.
 */
const withTimeout = (promise, timeoutMs, fallback) =>
  Promise.race([
    promise.catch((error) => ({ ok: false, error: String(error?.message || error) })),
    new Promise((resolve) => setTimeout(() => resolve(fallback), timeoutMs)),
  ]);

/** Copy the host-state fields the background reports into our mirror. */
function applyNativeStatus(result) {
  if (!result || typeof result !== 'object') return;

  if (result.ok === false) {
    native.unavailable = true;
    native.state = 'unavailable';
    if (typeof result.error === 'string' && result.error) native.lastError = result.error;
    return;
  }

  if (typeof result.available === 'boolean') native.unavailable = !result.available;
  if (typeof result.state === 'string' && result.state) native.state = result.state;
  if (typeof result.modelLoaded === 'boolean') native.modelLoaded = result.modelLoaded;
  if (typeof result.protocol === 'number') native.protocol = result.protocol;
  if (typeof result.lastError === 'string' && result.lastError) native.lastError = result.lastError;
  if ('hostVersion' in result) {
    native.hostVersion = typeof result.hostVersion === 'string' ? result.hostVersion : null;
  }
  if ('hostBuild' in result) {
    native.hostBuild = typeof result.hostBuild === 'string' ? result.hostBuild : null;
  }
}

/** Mirror of background.js's host version handshake fields (TEXT2SPEAK-17). */
function hostVersionFields() {
  const version = evaluateHostVersion(native.hostVersion, EXPECTED_HOST_VERSION);
  const known = Boolean(native.hostVersion) || native.protocol !== null;
  return {
    hostVersion: version.hostVersion || null,
    hostBuild: native.hostBuild || null,
    expectedHostVersion: version.expectedVersion,
    hostVersionStatus: known ? version.status : 'unknown',
    hostOutdated: known ? version.outdated : false,
  };
}

function rememberHostVersion(message) {
  if (message && typeof message.host_version === 'string' && message.host_version.trim()) {
    native.hostVersion = message.host_version.trim();
  }
  if (message && typeof message.host_build === 'string' && message.host_build.trim()) {
    native.hostBuild = message.host_build.trim();
  }
}

/**
 * Ask the service worker for the native port. Returns `true` when the host side
 * is usable; on `false` `native.lastError` explains why.
 */
async function ensureHost() {
  const result = await withTimeout(sendToBackground({ type: MSG.NATIVE_CONNECT }), 5_000, null);

  if (!result) {
    native.unavailable = true;
    native.state = 'unavailable';
    native.lastError = 'Service worker không phản hồi.';
    return false;
  }

  applyNativeStatus(result);
  if (result.ok === false) {
    native.unavailable = true;
    native.state = 'unavailable';
    native.lastError = result.error || native.lastError || 'native-unavailable';
    return false;
  }
  return true;
}

function onHostMessage(message) {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'pong') {
    rememberHostVersion(message);
    if (message.protocol !== PROTOCOL) {
      native.lastError = `Host giao thức ${message.protocol}, extension cần ${PROTOCOL}`;
      emit('engine', {
        engine: 'system',
        reason: 'native-error',
        message: 'Bộ đọc VieNeu cũ hơn extension - chạy lại install.ps1.',
      });
      native.unavailable = true;
      native.state = 'unavailable';
      return;
    }
    native.protocol = message.protocol;
    if (native.state === 'connecting' || native.state === 'idle') {
      native.state = native.modelLoaded ? 'ready' : 'warming';
    }
    return;
  }

  if (Array.isArray(message.voices)) {
    native.voiceCache = normaliseVoices(message);
    emit('voices', { defaultVoice: native.voiceCache.defaultVoice, count: native.voiceCache.voices.length });
    return;
  }

  if (message.ok === false) {
    onHostError(message);
    return;
  }

  if (typeof message.model_loaded === 'boolean') {
    rememberHostVersion(message);
    native.modelLoaded = message.model_loaded;
    if (native.modelLoaded) native.state = 'ready';
    else if (message.model_loading) native.state = 'warming';
  }

  if ('audio_b64' in message) onHostAudio(message);
  if (message.done === true) onHostDone(message);
}

/** Reason string for content.js/popup toasts: identifies why the OS voice took over. */
function fallbackReasonFor(code) {
  if (code === 'NATIVE_UNAVAILABLE') return 'native-unavailable';
  if (code === 'HOST_CRASHED') return 'host-crash';
  return 'native-error';
}

function onHostError(message) {
  const active = state.active;
  const requestId = message.request_id;
  const code = message.error?.code || 'SYNTH_FAILED';
  const text = message.error?.message || 'Bộ đọc VieNeu gặp lỗi.';

  if (code === 'CANCELLED') return; // we asked for it
  if (typeof message.model_loaded === 'boolean') {
    native.modelLoaded = message.model_loaded;
  }
  if (code === 'NATIVE_UNAVAILABLE') {
    native.unavailable = true;
    native.state = 'unavailable';
    native.lastError = text;
  }

  if (!active || active.engine !== 'native' || active.id !== requestId) {
    // Not a read we are still streaming: surface it as a host-level event so the
    // popup can explain (model missing, voices missing, licence, protocol...).
    if (
      code === 'MODEL_MISSING' ||
      code === 'VOICES_MISSING' ||
      code === 'LICENSE_REFUSED' ||
      code === 'NATIVE_UNAVAILABLE'
    ) {
      emit('engine', { engine: 'system', reason: fallbackReasonFor(code), message: text, code });
      return;
    }
    emit('host', { state: native.state, message: text, code });
    return;
  }

  const played = active.played > 0;
  const reason = fallbackReasonFor(code);
  cancelActive({ silent: true });
  if (active.mode === 'auto' && !played) {
    // Nothing was heard yet: the OS voice can still read this passage instantly.
    startSystem(active, reason);
    return;
  }
  emit('engine', { engine: 'system', reason, message: text, code, tabId: active.tabId });
  emit('error', { message: text, code, tabId: active.tabId });
}

// ---------------------------------------------------------------------------
// Host audio pipeline (one in-flight speak at a time)
// ---------------------------------------------------------------------------

function onHostAudio(message) {
  const active = state.active;
  if (!active || active.engine !== 'native' || active.id !== message.request_id) return; // stale
  if (active.cancelled) return;

  active.frames += 1;
  active.inbox.set(message.seq, message);
  drainFrames(active);
}

function drainFrames(active) {
  while (active.inbox.has(active.nextSeq)) {
    const message = active.inbox.get(active.nextSeq);
    active.inbox.delete(active.nextSeq);
    active.nextSeq += 1;
    active.pendingDecodes += 1;
    // Decoding is serialised: decodeAudioData is async and out-of-order pushes
    // would scramble the sentence order.
    active.decodeChain = active.decodeChain
      .then(() => decodeAndPush(active, message))
      .catch((error) => failActive(active, error))
      .finally(() => {
        active.pendingDecodes = Math.max(0, active.pendingDecodes - 1);
        maybeFinish(active);
      });
  }
}

async function decodeAndPush(active, message) {
  if (state.active !== active || active.cancelled) return;

  const binary = atob(message.audio_b64 || '');
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);

  const context = getAudioContext();
  const buffer = await context.decodeAudioData(bytes.buffer);
  if (state.active !== active || active.cancelled) return;

  if (!player) return;
  player.push(buffer.getChannelData(0), buffer.sampleRate, active.rate);
  active.played += 1;
  emit('alive', { tabId: active.tabId });
  maybeFinish(active);
}

function onHostDone(message) {
  const active = state.active;
  if (!active || active.engine !== 'native' || active.id !== message.request_id) return;
  active.synthDone = true;
  maybeFinish(active);
}

function maybeFinish(active) {
  if (state.active !== active || active.cancelled) return;
  if (active.engine !== 'native') return;
  if (playback.paused) return; // resume() re-checks and finishes if needed
  if (!active.synthDone) return;
  if (active.pendingDecodes > 0) return;
  if (player && player.pending > 0) return;
  if (active.inbox.size > 0) return;

  // cancelActive() re-arms the keep-alive tone when preload is on, which leaves
  // this document's audio graph warm for a follow-up read. The tone is
  // opportunistic: measured, it does not hold the document open and the host
  // itself is kept warm by the service worker's native port.
  cancelActive({ silent: true });
  emit('ended', { engine: 'native', id: active.id, tabId: active.tabId });
}

function failActive(active, error) {
  if (state.active !== active) return;
  cancelActive({ silent: true });
  emit('error', { message: String(error?.message || error), tabId: active.tabId });
}

// ---------------------------------------------------------------------------
// AudioContext / liveness
// ---------------------------------------------------------------------------

const ALIVE_INTERVAL_MS = 5_000;

function startAlive(tabId) {
  stopAlive();
  aliveTimer = setInterval(() => emit('alive', { tabId: tabId ?? null }), ALIVE_INTERVAL_MS);
}

function stopAlive() {
  if (aliveTimer) {
    clearInterval(aliveTimer);
    aliveTimer = null;
  }
}

function getAudioContext() {
  if (!audioContext) audioContext = new AudioContext();
  return audioContext;
}

async function suspendPlaybackContext() {
  await getAudioContext().suspend();
}

async function resumePlaybackContext() {
  const context = getAudioContext();
  try {
    await Promise.race([context.resume(), new Promise((resolve) => setTimeout(resolve, 250))]);
  } catch {
    // checked below
  }
  if (context.state === 'suspended') {
    throw new Error('Trình duyệt chưa cho phát âm thanh - hãy bấm Đọc lại.');
  }
}

function startKeepAlive() {
  if (keepAlive) return;
  try {
    const context = getAudioContext();
    if (context.state === 'suspended') context.resume?.().catch(() => {});
    const buffer = context.createBuffer(1, Math.floor(context.sampleRate * 0.5), context.sampleRate);
    const source = context.createBufferSource();
    const gain = context.createGain();
    gain.gain.value = 0.00001;
    source.buffer = buffer;
    source.loop = true;
    source.connect(gain).connect(context.destination);
    source.start();
    keepAlive = { source, gain };
  } catch (error) {
    console.warn('[tts] keep-alive failed', error);
  }
}

function stopKeepAlive() {
  if (!keepAlive) return;
  const { source, gain } = keepAlive;
  keepAlive = null;
  try {
    source.stop();
  } catch {
    // already stopped
  }
  for (const node of [source, gain]) {
    try {
      node.disconnect();
    } catch {
      // already disconnected
    }
  }
}

/**
 * `true` when the service worker reports a usable native port: `idle` means the
 * port was never asked for, `unavailable` means this browser has no host at all.
 */
function hostReachable() {
  return native.state !== 'idle' && native.state !== 'unavailable';
}

/**
 * Decide the silent tone from the preload setting and the host. The tone is
 * opportunistic/legacy: measured, it does not keep this document alive (Chrome
 * closes it ~30 s after the last sound either way) and it is not what keeps the
 * host or the loaded model warm - the service worker's native port does that.
 * Leaving it running only keeps the audio graph of a still-living document warm,
 * so a follow-up read here skips graph setup. With `preload` off, or no usable
 * host, it is dropped so no audio node outlives its purpose.
 */
function refreshKeepAlive() {
  if (lastSettings.preload === false || native.unavailable || !hostReachable()) {
    stopKeepAlive();
    return;
  }
  startKeepAlive();
}

// ---------------------------------------------------------------------------
// System voice (instant fallback)
// ---------------------------------------------------------------------------

let systemVoices = [];

function refreshSystemVoices() {
  try {
    systemVoices = speechSynthesis.getVoices() || [];
  } catch {
    systemVoices = [];
  }
}

refreshSystemVoices();
try {
  speechSynthesis.addEventListener?.('voiceschanged', refreshSystemVoices);
} catch {
  // ignore
}

function pickSystemVoice(voiceName) {
  if (!systemVoices.length) refreshSystemVoices();
  if (voiceName) {
    const exact = systemVoices.find((voice) => voice.name === voiceName);
    if (exact) return exact;
  }
  return systemVoices.find((voice) => String(voice.lang || '').toLowerCase().startsWith('vi')) || null;
}

/**
 * Read `active.text` with the operating-system voice. `reason` is echoed to the
 * page so content.js can explain why the neural voice was not used.
 *
 * OS fallback note: speechSynthesis exposes no pause/silence control, so the
 * custom comma/sentence/newline pauses and `smoothComma` apply to the native
 * VieNeu engine only; the OS voice keeps its default sentence chunking.
 */
function startSystem(previous, reason) {
  const { id, text, rate, tabId, voiceName, mode, voiceId } = previous;
  cancelActive({ silent: true });

  const chunks = chunkForSpeech(text);
  if (!chunks.length) {
    emit('error', { message: 'Không có văn bản để đọc', tabId });
    return;
  }

  const active = {
    id,
    engine: 'system',
    tabId,
    cancelled: false,
    index: 0,
    text,
    rate: clampRate(rate),
    voiceId: voiceId || lastSettings.voiceId,
    voiceName: voiceName ?? lastSettings.systemVoiceName ?? '',
    mode,
    played: 0,
    inbox: new Map(),
    nextSeq: 0,
    frames: 0,
    decodeChain: Promise.resolve(),
    synthDone: true,
    pendingDecodes: 0,
    speaker: null,
  };
  state.active = active;
  state.engine = 'system';
  playback.start('system', {
    rate: active.rate,
    voiceId: active.voiceId,
    voiceName: active.voiceName,
  });

  const talk = {
    speak: (utterance) => speechSynthesis.speak(utterance),
    cancel: () => speechSynthesis.cancel(),
    pause: () => speechSynthesis.pause(),
    resume: () => speechSynthesis.resume(),
  };

  const speaker = new SystemSpeaker({
    chunks,
    rate: active.rate,
    voiceName: active.voiceName,
    speechSynthesis: talk,
    Utterance: SpeechSynthesisUtterance,
    pickVoice: pickSystemVoice,
    defaultLang: DEFAULT_LANG,
    onEnded: () => {
      if (state.active !== active || active.cancelled) return;
      cancelActive({ silent: true });
      emit('ended', { engine: 'system', id, tabId });
    },
    onError: (fault) => {
      if (state.active !== active || active.cancelled) return;
      cancelActive({ silent: true });
      emit('error', { message: `Giọng hệ thống lỗi: ${fault || 'không rõ'}`, tabId });
    },
  });
  active.speaker = speaker;

  startAlive(tabId);
  emit('engine', { engine: 'system', reason: reason || 'forced', tabId });
  emitPlayback(active);
  emit('alive', { tabId });
  speaker.start();
}

// ---------------------------------------------------------------------------
// Pause / resume / live settings
// ---------------------------------------------------------------------------

function activeMatchesTab(active, message) {
  return (
    message?.tabId == null ||
    active?.tabId == null ||
    active.tabId === message.tabId
  );
}

async function handlePause(message) {
  const active = state.active;
  if (!active || active.cancelled) return { ok: true, state: PLAYBACK_STATES.IDLE };
  if (!activeMatchesTab(active, message)) {
    return { ok: false, error: 'not-active-tab', state: playback.state, engine: playback.engine };
  }
  if (playback.state !== PLAYBACK_STATES.PLAYING) {
    return { ok: true, state: playback.state, engine: playback.engine };
  }
  try {
    await playback.pause();
  } catch (error) {
    return {
      ok: false,
      error: String(error?.message || error),
      state: playback.state,
      engine: playback.engine,
    };
  }
  if (state.active !== active) {
    return { ok: true, state: playback.state, engine: playback.engine };
  }
  emitPlayback(active);
  emit('alive', { tabId: active.tabId });
  return { ok: true, state: playback.state, engine: playback.engine };
}

async function handleResume(message) {
  const active = state.active;
  if (!active || active.cancelled) return { ok: true, state: PLAYBACK_STATES.IDLE };
  if (!activeMatchesTab(active, message)) {
    return { ok: false, error: 'not-active-tab', state: playback.state, engine: playback.engine };
  }
  if (playback.state !== PLAYBACK_STATES.PAUSED) {
    return { ok: true, state: playback.state, engine: playback.engine };
  }
  try {
    await playback.resume();
  } catch (error) {
    return {
      ok: false,
      error: String(error?.message || error),
      state: playback.state,
      engine: playback.engine,
    };
  }
  if (state.active !== active) {
    return { ok: true, state: playback.state, engine: playback.engine };
  }
  emitPlayback(active);
  emit('alive', { tabId: active.tabId });
  if (active.engine === 'native') maybeFinish(active);
  return { ok: true, state: playback.state, engine: playback.engine };
}

/**
 * Live settings change while reading.
 * - native: `active.rate` is read by decodeAndPush(), so the next sentence/
 *   frame decoded uses the new rate; chunks already scheduled keep their rate.
 *   The voice cannot change inside a running host job, so it applies to the
 *   next Speak (the new voice id is already stored by the worker/popup).
 * - system: SystemSpeaker updates its rate/voice for the next utterance.
 */
function handleUpdate(message) {
  const settings = settingsFrom(message);
  lastSettings = settings;
  const active = state.active;
  if (!active || active.cancelled) return { ok: true, active: false };

  const rate = clampRate(settings.rate);
  const voiceId = voiceOrDefault(settings.voiceId);
  const voiceName = settings.systemVoiceName || '';
  const changes = playback.update({ rate, voiceId, voiceName });

  active.rate = rate;
  active.voiceId = voiceId;
  active.voiceName = voiceName;
  if (active.engine === 'system' && active.speaker) {
    active.speaker.update({ rate, voiceName });
  }

  if (changes.rateChanged || changes.voiceChanged) emitPlayback(active);
  return {
    ok: true,
    active: true,
    state: playback.state,
    engine: active.engine,
    rate: active.rate,
    voiceId: active.voiceId,
    voiceName: active.voiceName,
    ...changes,
  };
}

// ---------------------------------------------------------------------------
// Stop / cancel
// ---------------------------------------------------------------------------

/**
 * Cancel whatever is playing (native or system) and drop late host frames.
 * `skipNativeStop` (TEXT2SPEAK-19): when the background stops playback to free
 * the host's single synthesis slot for a WAV export, it already supersedes the
 * old job by posting a new `speak`; a late `stop` from here would instead cancel
 * the export job, so the caller asks us to skip the NATIVE_STOP message.
 */
function cancelActive({ silent = false, skipNativeStop = false } = {}) {
  const active = state.active;
  const engine = playback.engine || active?.engine || null;
  if (active) {
    active.cancelled = true;
    if (active.engine === 'native' && !skipNativeStop) {
      // The port lives in the service worker: ask it to stop the host job.
      sendToBackground({ type: MSG.NATIVE_STOP, request_id: active.id }).catch(() => {});
    }
    if (active.speaker) {
      active.speaker.stop();
      active.speaker = null;
    }
  }
  state.active = null;
  stopAlive();

  if (player) {
    player.stop();
    player = null;
  }
  try {
    speechSynthesis.cancel();
  } catch {
    // ignore
  }
  // cancel() while paused can leave speechSynthesis stuck paused.
  try {
    speechSynthesis.resume?.();
  } catch {
    // ignore
  }
  // Not `stopKeepAlive()`: a normal end must leave the model warm when preload
  // is on (see refreshKeepAlive), and only drop the tone when it should not.
  refreshKeepAlive();

  const snapshotBeforeStop = playback.snapshot();
  const wasActive = playback.active;
  playback.stop();
  if (wasActive) {
    emit('playback', {
      ...snapshotBeforeStop,
      state: PLAYBACK_STATES.IDLE,
      engine: snapshotBeforeStop.engine || engine,
      id: active?.id ?? null,
      tabId: active?.tabId ?? null,
    });
  }
  if (!silent) emit('stopped', { tabId: active?.tabId ?? null });
}

// Monotonic request token. Every new Speak bumps it; Stop bumps it too, so a
// request that is still awaiting the host or an AudioContext resume can tell
// that it has been overtaken and must not start playing afterwards.
let speakGeneration = 0;
const isStale = (generation) => generation !== speakGeneration;

// ---------------------------------------------------------------------------
// Speak
// ---------------------------------------------------------------------------

function newPlayer(active) {
  const context = getAudioContext();
  return new SpeechPlayer({
    createBuffer: (pcm, sampleRate) => {
      const buffer = context.createBuffer(1, pcm.length, sampleRate);
      buffer.copyToChannel(pcm, 0);
      return buffer;
    },
    createSource: (buffer) => {
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      return source;
    },
    now: () => context.currentTime,
    onDrained: () => maybeFinish(active),
    suspendAudio: () => suspendPlaybackContext(),
    resumeAudio: () => resumePlaybackContext(),
  });
}

async function handleSpeak(message) {
  const generation = (speakGeneration += 1);
  const settings = settingsFrom(message);
  // Every SPEAK carries the current settings snapshot (the worker attaches it),
  // so take it here: the keep-alive decision later must follow today's `preload`.
  lastSettings = settings;
  const mode = engineOrDefault(settings.engine);
  const rate = clampRate(settings.rate);
  const voiceId = voiceOrDefault(settings.voiceId);
  const tabId = message.tabId ?? null;
  const rawText = String(message.text ?? '').trim();

  if (!rawText) return { ok: false, error: 'Không có văn bản để đọc' };

  // Shared pre-processing point for BOTH engines:
  //   1. cleanText() strips markdown/emoji/URL/e-mail (and expands the safe VN
  //      abbreviation list) while keeping punctuation/newlines/numbers,
  //   2. the custom pronunciation dictionary,
  //   3. the built-in Vietnamese normalisation (unless `normalizeSpeech` is off).
  // The settings snapshot is attached by the service worker; `DEFAULTS` supplies
  // the fallbacks. Never log text here.
  const cleaningOn = settings.cleanText !== false;
  const abbreviationsOn = settings.cleanAbbreviations !== false;
  const cleaned =
    cleaningOn || abbreviationsOn
      ? cleanText(rawText, {
          markdown: cleaningOn,
          emoji: cleaningOn,
          removeUrls: cleaningOn,
          removeEmails: cleaningOn,
          abbreviations: abbreviationsOn,
        })
      : rawText;
  const text = prepareSpeechText(cleaned, {
    dictionary: settings.speechDictionary,
    normalizeSpeech: settings.normalizeSpeech !== false,
  });
  if (!text) return { ok: false, error: 'Không có văn bản để đọc' };

  cancelActive({ silent: true });

  const base = {
    id: newId(),
    tabId,
    text,
    voiceName: settings.systemVoiceName || '',
    rate,
    voiceId,
    mode,
    engine: 'system',
    cancelled: false,
    played: 0,
    inbox: new Map(),
    nextSeq: 0,
    frames: 0,
    decodeChain: Promise.resolve(),
    synthDone: false,
    pendingDecodes: 0,
  };

  if (mode === 'system') {
    startSystem(base, 'forced');
    return { ok: true, engine: 'system' };
  }

  // The port lives in the service worker; ask it before committing to native.
  if (!(await ensureHost())) {
    const reason = native.unavailable ? 'native-unavailable' : 'native-error';
    if (mode === 'native') {
      return {
        ok: false,
        error:
          'Chưa kết nối được bộ đọc VieNeu. Chạy install.ps1 (hoặc kiểm tra host.log) rồi thử lại.',
      };
    }
    startSystem(base, reason);
    return { ok: true, engine: 'system' };
  }

  // Offscreen documents have no user activation of their own: make sure the
  // AudioContext really runs before promising native playback.
  const context = getAudioContext();
  try {
    await Promise.race([context.resume(), new Promise((resolve) => setTimeout(resolve, 250))]);
  } catch {
    // handled below
  }
  if (isStale(generation)) return { ok: true, stale: true };

  if (context.state !== 'running') {
    if (mode === 'native') {
      return { ok: false, error: 'Trình duyệt chưa cho phát âm thanh - hãy bấm Đọc lại.' };
    }
    startSystem(base, 'audio-blocked');
    return { ok: true, engine: 'system' };
  }

  const active = { ...base, engine: 'native', generation };
  state.active = active;
  state.engine = 'native';
  player = newPlayer(active);
  playback.start('native', {
    rate: active.rate,
    voiceId: active.voiceId,
    voiceName: active.voiceName,
  });
  startKeepAlive();
  startAlive(tabId);
  emitPlayback(active);

  // The worker posts this frame to the host port; the audio frames come back as
  // NATIVE_FRAME messages handled by onHostMessage(). Pause/smooth options are
  // sent per-request from the current settings snapshot (OS fallback voices do
  // not support custom pauses - see startSystem()).
  const sent = await withTimeout(
    sendToBackground({
      type: MSG.NATIVE_SPEAK,
      request_id: active.id,
      // Lets the worker toast "Host cũ — cần cập nhật" in the reading tab once.
      tabId: active.tabId,
      text,
      voice_id: voiceId,
      speed: rate,
      options: speechOptionsFrom(settings),
    }),
    10_000,
    null,
  );

  if (!sent || sent.ok === false) {
    if (mode === 'native') {
      cancelActive({ silent: true });
      return { ok: false, error: sent?.error || 'Không gửi được yêu cầu tới bộ đọc VieNeu.' };
    }
    startSystem(base, 'native-error');
    return { ok: true, engine: 'system' };
  }

  emit('engine', { engine: 'native', voiceId, tabId });
  return { ok: true, engine: 'native', voiceId };
}

// ---------------------------------------------------------------------------
// Voices / warm / status
// ---------------------------------------------------------------------------

async function requestVoices(settings, timeoutMs = 5_000) {
  if (native.voiceCache) return { ok: true, ...native.voiceCache };

  const failed = (error) => ({
    ok: false,
    voices: [],
    defaultVoice: voiceOrDefault(settings.voiceId),
    error: error || native.lastError || 'Host chưa cài',
  });

  const result = await withTimeout(
    sendToBackground({ type: MSG.NATIVE_VOICES }),
    timeoutMs,
    null,
  );

  if (!result) return failed('Host không trả lời');
  if (result.ok === false) {
    applyNativeStatus(result);
    return failed(result.error);
  }

  // The worker normalises the host payload; `defaultVoice` is camelCase here.
  const normalised = normaliseVoices(result);
  native.voiceCache = {
    voices: normalised.voices,
    defaultVoice: result.defaultVoice || normalised.defaultVoice,
  };
  return { ok: true, ...native.voiceCache };
}

async function handleWarm(message) {
  const settings = settingsFrom(message);
  const mode = engineOrDefault(settings.engine);
  lastSettings = settings;

  if (mode === 'system' || settings.preload === false) {
    return { ok: true, skipped: mode === 'system' ? 'system' : 'preload-off' };
  }

  const result = await withTimeout(sendToBackground({ type: MSG.NATIVE_WARM }), 10_000, null);
  if (!result) {
    return { ok: false, unavailable: true, error: 'Service worker không phản hồi.' };
  }
  applyNativeStatus(result);

  if (result.ok === false) {
    return {
      ok: false,
      unavailable: true,
      error: native.lastError || 'Chưa cài bộ đọc VieNeu (chạy install.ps1).',
    };
  }

  startKeepAlive();
  return { ok: true, warming: Boolean(result.warming), state: native.state };
}

async function handleStatus(message) {
  refreshSystemVoices();

  // The worker passes its host snapshot along; fall back to asking it when this
  // document is reached directly.
  const status = message?.native || (await withTimeout(sendToBackground({ type: MSG.NATIVE_STATUS }), 5_000, null));
  applyNativeStatus(status);

  const reachable = hostReachable();
  return {
    ok: true,
    engine: state.engine,
    hostState: native.unavailable ? 'unavailable' : native.state,
    host: reachable
      ? {
          state: native.state,
          protocol: native.protocol,
          modelLoaded: native.modelLoaded,
          voices: native.voiceCache?.voices.length ?? 0,
          lastError: native.lastError,
          ...hostVersionFields(),
        }
      : null,
    native: {
      available: !native.unavailable,
      state: native.state,
      modelLoaded: native.modelLoaded,
      defaultVoice: native.voiceCache?.defaultVoice || null,
      voices: native.voiceCache?.voices.length || 0,
      ...hostVersionFields(),
    },
    active: state.active
      ? {
          id: state.active.id,
          engine: state.active.engine,
          state: playback.state,
          tabId: state.active.tabId,
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== TARGET.OFFSCREEN) return false;

  const respond = (promise) => {
    promise
      .then((value) => sendResponse(value ?? { ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  };

  switch (message.type) {
    case MSG.SPEAK: {
      // Acknowledge immediately: the host answers with events, and holding the
      // service worker's message port open is not needed for that.
      handleSpeak(message).then(
        (result) => {
          if (result?.ok === false && result.error) {
            emit('error', { message: result.error, tabId: message.tabId ?? null });
          }
        },
        (error) => emit('error', { message: String(error?.message || error), tabId: message.tabId ?? null }),
      );
      sendResponse({ ok: true, accepted: true });
      return false;
    }
    case PLAYBACK_MSG.PAUSE:
      return respond(handlePause(message));
    case PLAYBACK_MSG.RESUME:
      return respond(handleResume(message));
    case PLAYBACK_MSG.UPDATE:
      sendResponse(handleUpdate(message));
      return false;
    case MSG.STOP: {
      const activeTab = state.active?.tabId;
      // A tab that finishes sending STOP is the one that started playback; a
      // tab closing must not silence another tab's reading.
      if (message.tabId == null || activeTab == null || activeTab === message.tabId) {
        speakGeneration += 1;
        cancelActive({ skipNativeStop: message.skipNativeStop === true });
      }
      sendResponse({ ok: true });
      return false;
    }
    case MSG.STATUS:
      return respond(handleStatus(message));
    case MSG.WARM:
      return respond(handleWarm(message));
    case MSG.VOICES:
      return respond(requestVoices({ ...lastSettings, ...(message.settings || {}) }));
    case CONTEXT_MSG.READ_CLIPBOARD:
      return respond(readClipboardText());
    case MSG.NATIVE_FRAME: {
      // The service worker owns the native port; every host frame arrives here
      // from it. A content script reports its tab and must never inject frames.
      if (sender?.tab) {
        sendResponse({ ok: false, error: 'forbidden' });
        return false;
      }
      // The `seq` inbox / decode chain inside onHostMessage() is unchanged.
      onHostMessage(message.frame);
      sendResponse({ ok: true });
      return false;
    }
    case EXPORT_MSG.BLOB_START:
      return respond(Promise.resolve(startExportBlob(message)));
    case EXPORT_MSG.BLOB_CHUNK:
      return respond(Promise.resolve(appendExportBlobChunk(message)));
    case EXPORT_MSG.BLOB_COMMIT:
      return respond(Promise.resolve(commitExportBlob(message)));
    default:
      return false;
  }
});

/**
 * Read the clipboard on behalf of the service worker (workers have no clipboard
 * API and no DOM). The manifest declares `clipboardRead`; the offscreen document
 * is created with the CLIPBOARD reason as well as AUDIO_PLAYBACK. Prefer the
 * async clipboard API, then fall back to a hidden textarea + paste command for
 * Chromium builds that refuse navigator.clipboard in an unfocused document. An
 * empty clipboard is `{ ok: true, text: '' }`; a denied/unavailable one is
 * CLIPBOARD_BLOCKED so the background can toast a distinct message.
 */
async function readClipboardText() {
  try {
    if (globalThis.navigator?.clipboard?.readText) {
      const text = await globalThis.navigator.clipboard.readText();
      return { ok: true, text: typeof text === 'string' ? text : '' };
    }
  } catch {
    // Permission denied / no focus: try the paste command below.
  }

  try {
    const area = document.createElement('textarea');
    area.value = '';
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
    (document.body || document.documentElement)?.appendChild(area);
    area.focus();
    area.select();
    const pasted = typeof document.execCommand === 'function' ? document.execCommand('paste') : false;
    const text = pasted ? area.value : '';
    area.remove();
    if (pasted) return { ok: true, text: typeof text === 'string' ? text : '' };
  } catch {
    // Clipboard access is blocked.
  }

  return {
    ok: false,
    code: 'CLIPBOARD_BLOCKED',
    error: 'Trình duyệt không cho đọc clipboard hoặc chưa cấp quyền clipboardRead.',
  };
}

// This document cannot read settings (no `chrome.storage` here), and the WARM
// that the service worker sends after creating us can arrive before this
// listener exists. Announcing ourselves makes the configure step deterministic.
chrome.runtime
  .sendMessage({ target: TARGET.BACKGROUND, type: MSG.HELLO })
  .catch(() => {});

// ---------------------------------------------------------------------------
// Service-worker keep-alive
// ---------------------------------------------------------------------------

// The native port held by the service worker keeps it alive (Chrome 105+) and is
// what keeps the host warm; this channel is how the worker learns that an audio
// document exists (to configure a fresh one, and to clear its "tone already
// requested" flag when we go away). The 20 s ping below is only a cheap extra
// idle-timer renewal while the document lives - it never reaches the native port
// and the host's lifetime does not depend on it.
const KEEPALIVE_PORT = 'readaloud-keepalive';
const KEEPALIVE_PING_MS = 20_000;
const KEEPALIVE_RETRY_MS = 1_000;
const KEEPALIVE_RETRY_MAX_MS = 10_000;

let keepalivePort = null;
let keepaliveTimer = null;
let keepalivePing = null;
let keepaliveDelay = KEEPALIVE_RETRY_MS;

function stopKeepalivePing() {
  if (keepalivePing) {
    clearInterval(keepalivePing);
    keepalivePing = null;
  }
}

function connectKeepalive() {
  if (keepalivePort) return;

  let port;
  try {
    port = chrome.runtime.connect({ name: KEEPALIVE_PORT });
  } catch (error) {
    // The worker is restarting: retry with a growing delay, never in a tight loop.
    console.warn('[tts] keep-alive port failed', error);
    if (!keepaliveTimer) {
      keepaliveTimer = setTimeout(() => {
        keepaliveTimer = null;
        connectKeepalive();
      }, keepaliveDelay);
      keepaliveDelay = Math.min(keepaliveDelay * 2, KEEPALIVE_RETRY_MAX_MS);
    }
    return;
  }

  keepalivePort = port;
  keepaliveDelay = KEEPALIVE_RETRY_MS;
  port.onMessage.addListener(() => {});

  stopKeepalivePing();
  keepalivePing = setInterval(() => {
    try {
      port.postMessage({ type: 'keepalive', at: Date.now() });
    } catch {
      // The onDisconnect handler below reconnects.
    }
  }, KEEPALIVE_PING_MS);

  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    stopKeepalivePing();
    if (keepalivePort === port) keepalivePort = null;
    // The worker idled out or is reloading. Reconnect (backed off) so it - and
    // the native host - come back while this document is still alive.
    if (!keepaliveTimer) {
      keepaliveTimer = setTimeout(() => {
        keepaliveTimer = null;
        connectKeepalive();
      }, keepaliveDelay);
      keepaliveDelay = Math.min(keepaliveDelay * 2, KEEPALIVE_RETRY_MAX_MS);
    }
  });
}

connectKeepalive();
