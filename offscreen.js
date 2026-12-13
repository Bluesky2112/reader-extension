// Offscreen document: the audio host.
//
// MV3 service workers cannot play audio or keep a WASM model alive, so the
// engine and the AudioContext live here. The service worker routes messages;
// this document owns the playback queue and streams chunks to the speaker.

import {
  DEFAULT_LANG,
  DEFAULTS,
  INIT_TOTAL_MS,
  MSG,
  RESET_TIMEOUT_MS,
  SYNTH_PIPELINE_DEPTH,
  TARGET,
  clampRate,
  voiceOrDefault,
} from './lib/constants.js';
import { SpeechPlayer } from './lib/playback.js';
import { chunkForSpeech } from './lib/text.js';
import { hasVoice, listStored, removeVoice } from './lib/piper/cache.js';

// The engine lives in a module worker. A fatal failure (crash, WASM OOM, a hung
// init) leaves that Worker dead, and postMessage into a dead worker is silently
// dropped: every retry would then wait out the whole init deadline. failEngine()
// swaps in a fresh worker instead.
let synthWorker = null;
// At most one respawn per worker lifetime, otherwise a worker that cannot even
// load its module would be respawned on every error event (a tight loop).
// Cleared as soon as the fresh worker actually says something.
let workerFailedSinceSpawn = false;

const state = {
  workerState: 'idle', // idle | loading | ready | error
  voiceId: null,
  phase: null,
  progress: null,
  error: null,
  runtime: null,
  active: null,
  // Tab that is waiting for a neural engine so its progress toasts can be routed
  // to that page; null when the init came from the popup or a background warm-up.
  statusTabId: null,
  initTimer: null,
};

let audioContext = null;
let player = null;
// Callers waiting for an initialised engine, keyed by voice. A `ready`/`error`
// for voice A must never settle a caller that is waiting for voice B.
const initWaiters = new Map(); // voiceId -> Set<{ resolve, reject }>
const pendingInits = new Set(); // voices with an init still in flight
// A 63 MB model can outlast INIT_TOTAL_MS on a slow link, so steady download
// progress re-arms the deadline. Throttled: a status burst must not churn timers.
const INIT_REARM_THROTTLE_MS = 5_000;
let lastInitArmAt = 0;
let keepAlive = null;

/**
 * Terminate the previous worker (if any) and bind the handlers on a fresh one.
 * Named listeners keep a respawn free of the anonymous closures that would
 * accumulate on a `Worker` we are about to terminate.
 *
 * Deliberately does NOT touch `workerFailedSinceSpawn`: only a real message from
 * the new worker clears that flag, so a worker whose module fails to load is
 * respawned once and not again.
 */
function spawnSynthWorker() {
  if (synthWorker) {
    synthWorker.removeEventListener('message', onWorkerMessage);
    synthWorker.removeEventListener('error', onWorkerError);
    synthWorker.removeEventListener('messageerror', onWorkerMessageError);
    try {
      synthWorker.terminate();
    } catch {
      // already gone
    }
  }
  synthWorker = new Worker(new URL('./lib/piper/worker.js', import.meta.url), { type: 'module' });
  synthWorker.addEventListener('message', onWorkerMessage);
  synthWorker.addEventListener('error', onWorkerError);
  synthWorker.addEventListener('messageerror', onWorkerMessageError);
}

spawnSynthWorker();

// Chrome may close an idle offscreen document. While a model downloads or the
// session is being created there is nothing audible yet, so a barely audible
// loop keeps the document alive until the engine is ready.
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
  try {
    source.disconnect();
  } catch {
    // already disconnected
  }
  try {
    gain.disconnect();
  } catch {
    // already disconnected
  }
}

// ---------------------------------------------------------------------------
// Messaging helpers
// ---------------------------------------------------------------------------

function emit(type, detail = {}) {
  chrome.runtime
    .sendMessage({ target: TARGET.BACKGROUND, type: MSG.EVENT, event: { type, ...detail } })
    .catch(() => {});
}

// MV3 offscreen documents get only `chrome.runtime` (no `chrome.storage`), so
// the service worker - the settings owner - attaches a `settings` snapshot to
// every message that needs one.
function settingsFrom(message) {
  return { ...DEFAULTS, ...(message?.settings || {}) };
}

/** A dead worker or a hung init must fail loudly instead of waiting forever. */
function failEngine(message) {
  const tabId = state.statusTabId;
  // A Speak is parked on initNeural: its rejection is reported by the SPEAK
  // caller (or triggers the OS-voice fallback). Emitting `error` here too would
  // hide the stop button and toast over a perfectly healthy fallback.
  const hadPendingSpeak = pendingInits.size > 0 && state.statusTabId != null;
  state.workerState = 'error';
  state.phase = null;
  state.progress = null;
  state.error = message;
  settleAllPending(new Error(message));
  stopKeepAlive();
  state.statusTabId = null;
  // Nothing queued on a dead worker can ever finish: drop the audio too.
  if (state.active) stopPlayback({ silent: true });
  // The worker that just failed is dead: postMessage into it would be dropped,
  // so the next Speak/init must talk to a fresh one. (Throttled per lifetime so
  // a worker whose module cannot load is not respawned in a loop.)
  if (!workerFailedSinceSpawn) {
    workerFailedSinceSpawn = true;
    spawnSynthWorker();
  }
  if (!hadPendingSpeak) emit('error', { message, tabId: tabId ?? null, voiceId: state.voiceId });
  emit('status', {
    state: 'error',
    voiceId: state.voiceId,
    phase: null,
    progress: null,
    tabId: tabId ?? null,
    error: message,
  });
}

function settleVoice(voiceId, error) {
  if (!voiceId) return;
  const waiters = initWaiters.get(voiceId);
  initWaiters.delete(voiceId);
  pendingInits.delete(voiceId);
  // Only stop pretending to play when nothing at all is still loading.
  if (pendingInits.size === 0) {
    clearInitDeadline();
    stopKeepAlive();
    state.statusTabId = null;
  }
  if (!waiters) return;
  for (const waiter of waiters) {
    if (error) waiter.reject(error);
    else waiter.resolve();
  }
}

/** Reject every init still in flight (the model was removed underneath it). */
function settleAllPending(error) {
  for (const voiceId of [...pendingInits]) settleVoice(voiceId, error);
}

// A whole init (config + 63 MB download + session + warm-up) must not hang the
// callers forever when the worker stalls.
function clearInitDeadline() {
  if (state.initTimer) {
    clearTimeout(state.initTimer);
    state.initTimer = null;
  }
}

function armInitDeadline(voiceId) {
  clearInitDeadline();
  // A fresh deadline also resets the re-arm throttle for this init.
  lastInitArmAt = Date.now();
  state.initTimer = setTimeout(() => {
    state.initTimer = null;
    const message = 'Nạp giọng neural quá lâu, đã huỷ. Kiểm tra kết nối rồi thử lại.';
    // Tear the worker down first: its init is what is stuck.
    try {
      synthWorker.postMessage({ type: 'reset' });
    } catch {
      // ignore
    }
    if (state.voiceId === voiceId) {
      state.workerState = 'error';
      state.voiceId = voiceId;
      state.phase = null;
      state.progress = null;
    }
    failEngine(message);
  }, INIT_TOTAL_MS);
}

async function buildStatus() {
  return {
    ok: true,
    state: state.workerState,
    voiceId: state.voiceId,
    phase: state.phase,
    progress: state.progress,
    error: state.error,
    runtime: state.runtime,
    active: state.active ? { id: state.active.id, engine: state.active.engine } : null,
    stored: await listStored(),
  };
}

// ---------------------------------------------------------------------------
// Neural engine lifecycle
// ---------------------------------------------------------------------------

function initNeural(voiceId, download, tabId = null) {
  if (state.workerState === 'ready' && state.voiceId === voiceId) return Promise.resolve();

  const promise = new Promise((resolve, reject) => {
    let waiters = initWaiters.get(voiceId);
    if (!waiters) {
      waiters = new Set();
      initWaiters.set(voiceId, waiters);
    }
    waiters.add({ resolve, reject });
    pendingInits.add(voiceId);
    // Nothing audible exists yet, so keep the document alive from here.
    startKeepAlive();
    // Join the init already running for this voice: it owns the message stream
    // (and its toast target), so a warm click must not steal it.
    if (state.workerState === 'loading' && state.voiceId === voiceId) return;
    // Every init that actually starts owns the toast target, `null` included:
    // a warm/download from the popup or the background must not inherit the tab
    // of an earlier Speak, or its progress lands in the wrong page.
    state.statusTabId = tabId;
    state.workerState = 'loading';
    state.voiceId = voiceId;
    state.phase = 'starting';
    state.progress = null;
    state.error = null;
    synthWorker.postMessage({ type: 'init', voiceId, download });
    armInitDeadline(voiceId);
    emit('status', { state: state.workerState, voiceId, phase: state.phase, tabId: state.statusTabId });
  });

  return promise;
}

function onWorkerMessage(event) {
  // Anything the worker says proves it is alive, so a later fatal error may
  // respawn it again.
  workerFailedSinceSpawn = false;
  const message = event.data || {};
  switch (message.type) {
    case 'status': {
      const voiceId = message.voiceId || state.voiceId;
      state.workerState = message.state === 'error' ? 'error' : 'loading';
      state.voiceId = voiceId;
      state.phase = message.phase || null;
      state.progress = message.progress || null;
      state.error = message.message || null;
      state.runtime = message.runtime || state.runtime;
      // Steady download progress pushes the total deadline forward; the worker's
      // 60 s no-bytes stall timeout stays the primary guard against a dead link.
      if (message.phase === 'download' && pendingInits.has(voiceId)) {
        if (Date.now() - lastInitArmAt >= INIT_REARM_THROTTLE_MS) armInitDeadline(voiceId);
      }
      emit('status', {
        state: state.workerState,
        voiceId,
        phase: state.phase,
        progress: state.progress,
        tabId: state.statusTabId,
      });
      if (message.state === 'error') {
        settleVoice(voiceId, new Error(message.message || 'Không nạp được giọng neural'));
      }
      break;
    }
    case 'ready': {
      const voiceId = message.voiceId || state.voiceId;
      state.workerState = 'ready';
      state.voiceId = voiceId;
      state.phase = null;
      state.progress = null;
      state.error = null;
      state.runtime = message.runtime || state.runtime;
      settleVoice(voiceId, null);
      emit('ready', { voiceId, runtime: state.runtime });
      break;
    }
    case 'audio':
      onAudio(message);
      break;
    case 'error':
      onSynthError(message);
      break;
    case 'cancelled':
      break;
    default:
      break;
  }
}

// A worker crash (WASM OOM, a syntax error after an update) must surface as an
// error rather than leaving the speak request pending forever. Both handlers are
// bound by spawnSynthWorker(), so a respawned worker reports the same way.
function onWorkerError(event) {
  failEngine(String(event?.error?.message || event?.message || 'Worker tổng hợp gặp lỗi'));
}

function onWorkerMessageError() {
  failEngine('Worker tổng hợp trả về dữ liệu không đọc được');
}

// ---------------------------------------------------------------------------
// Neural playback pipeline
// ---------------------------------------------------------------------------

// Audio can run for minutes without a single event, so the page cannot tell
// "still reading" from "engine died". One tiny pulse every few seconds is the
// liveness signal its watchdog needs.
const ALIVE_INTERVAL_MS = 5_000;
let aliveTimer = null;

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

function startNeural({ id, chunks, rate, voiceId, tabId }) {
  const context = getAudioContext();
  context.resume?.().catch(() => {});

  const active = {
    id,
    engine: 'neural',
    tabId,
    voiceId,
    chunks,
    rate,
    next: 0,
    inFlight: 0,
    received: 0,
    completed: 0, // received + failed: a failed chunk must not stall the session
    synthDone: false,
    cancelled: false,
  };
  state.active = active;

  player = new SpeechPlayer({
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
  });

  startAlive(tabId);
  pump(active);
}

function pump(active) {
  const depth = SYNTH_PIPELINE_DEPTH;
  while (!active.cancelled && active.inFlight < depth && active.next < active.chunks.length) {
    const index = active.next;
    active.next += 1;
    active.inFlight += 1;
    synthWorker.postMessage({
      type: 'synth',
      id: `${active.id}:${index}`,
      utteranceId: active.id,
      text: active.chunks[index],
      speed: active.rate,
    });
  }
  if (active.next >= active.chunks.length && active.inFlight === 0) {
    active.synthDone = true;
    maybeFinish(active);
  }
}

function onAudio(message) {
  const active = state.active;
  if (!active || active.cancelled || active.id !== message.utteranceId) return;

  active.inFlight = Math.max(0, active.inFlight - 1);
  active.received += 1;
  active.completed += 1;

  try {
    player?.push(message.pcm, message.sampleRate);
  } catch (error) {
    failActive(active, error);
    return;
  }

  pump(active);
  maybeFinish(active);
}

function onSynthError(message) {
  const active = state.active;
  if (!active || active.cancelled || active.id !== message.utteranceId) return;

  active.inFlight = Math.max(0, active.inFlight - 1);
  active.completed += 1;
  active.errors = active.errors || [];
  active.errors.push(message.message);
  console.warn('[tts] chunk failed', message.message);

  pump(active);

  if (active.received === 0) {
    failActive(active, new Error(message.message || 'Không tạo được âm thanh'));
    return;
  }
  // One chunk lost is not fatal: keep reading and tell the page.
  emit('warning', {
    message: 'Một đoạn không tổng hợp được, đã bỏ qua và đọc tiếp.',
    tabId: active.tabId,
  });
  maybeFinish(active);
}

function maybeFinish(active) {
  if (!active || state.active !== active || active.cancelled) return;
  if (!active.synthDone) return;
  if (active.completed < active.chunks.length) return;
  if (player && player.pending > 0) return;

  state.active = null;
  player = null;
  stopAlive();
  emit('ended', { engine: 'neural', id: active.id, tabId: active.tabId });
}

function failActive(active, error) {
  if (state.active !== active) return;
  state.active = null;
  stopAlive();
  if (player) {
    player.stop();
    player = null;
  }
  emit('error', { message: String(error?.message || error), tabId: active.tabId });
}

// ---------------------------------------------------------------------------
// Operating-system voice (instant fallback)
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

function startSystem({ id, chunks, rate, tabId, voiceName }) {
  const active = { id, engine: 'system', tabId, cancelled: false, index: 0 };
  state.active = active;
  const voice = pickSystemVoice(voiceName);

  const speakNext = () => {
    if (state.active !== active || active.cancelled) return;
    if (active.index >= chunks.length) {
      state.active = null;
      stopAlive();
      emit('ended', { engine: 'system', id, tabId });
      return;
    }

    const utterance = new SpeechSynthesisUtterance(chunks[active.index]);
    active.index += 1;
    utterance.rate = rate;
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    } else {
      utterance.lang = DEFAULT_LANG;
    }
    utterance.onend = speakNext;
    utterance.onerror = (event) => {
      if (event.error === 'interrupted' || event.error === 'canceled') return;
      if (state.active !== active) return;
      state.active = null;
      stopAlive();
      emit('error', { message: `Giọng hệ thống lỗi: ${event.error || 'không rõ'}`, tabId });
    };
    speechSynthesis.speak(utterance);
  };

  try {
    speechSynthesis.cancel();
  } catch {
    // ignore
  }
  startAlive(tabId);
  speakNext();
}

// ---------------------------------------------------------------------------
// Request handlers
// ---------------------------------------------------------------------------

function stopPlayback({ silent = false } = {}) {
  const active = state.active;
  if (active) {
    active.cancelled = true;
    if (active.engine === 'neural') synthWorker.postMessage({ type: 'stop', utteranceId: active.id });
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

  if (!silent) emit('stopped', { tabId: active?.tabId ?? null });
}

// Monotonic request token. Every new Speak bumps it; Stop bumps it too, so a
// request that is still awaiting the model or an AudioContext resume can tell
// that it has been overtaken and must not start playing afterwards.
let speakGeneration = 0;

const isStale = (generation) => generation !== speakGeneration;

async function handleSpeak(message) {
  // Newest click wins: a slower warm-up from an older click must not start
  // playing after the user has already asked for something else.
  const generation = (speakGeneration += 1);

  const settings = settingsFrom(message);
  if (isStale(generation)) return { ok: true, stale: true };

  const chunks = chunkForSpeech(message.text);
  if (!chunks.length) return { ok: false, error: 'Không có văn bản để đọc' };

  stopPlayback({ silent: true });

  const rate = clampRate(settings.rate);
  const voiceId = voiceOrDefault(settings.voiceId);
  const mode = ['auto', 'neural', 'system'].includes(settings.engine) ? settings.engine : DEFAULTS.engine;
  const tabId = message.tabId ?? null;
  const id = crypto.randomUUID();
  const neuralWarm = state.workerState === 'ready' && state.voiceId === voiceId;

  if (mode === 'system' || (mode === 'auto' && !neuralWarm)) {
    if (isStale(generation)) return { ok: true, stale: true };
    startSystem({ id, chunks, rate, tabId, voiceName: settings.systemVoiceName });

    if (mode === 'auto') {
      // Warm the neural voice for the next click, but never download silently.
      hasVoice(voiceId)
        .then((stored) => {
          // An older click's warm-up must not emit a stale engine event or
          // replace the init a newer request has already started.
          if (isStale(generation)) return;
          emit('engine', { engine: 'system', reason: stored ? 'warming' : 'not-downloaded', voiceId, tabId });
          // No tabId: this warm-up runs behind the OS voice and must not toast.
          if (stored) initNeural(voiceId, false).catch(() => {});
        })
        .catch(() => {});
    } else {
      emit('engine', { engine: 'system', reason: 'forced', voiceId, tabId });
    }
    return { ok: true, engine: 'system' };
  }

  try {
    await initNeural(voiceId, mode === 'neural', tabId);
  } catch (error) {
    if (isStale(generation)) return { ok: true, stale: true };
    if (mode === 'neural') {
      return { ok: false, error: `Không nạp được giọng neural: ${error.message}`, voiceId };
    }
    startSystem({ id, chunks, rate, tabId, voiceName: settings.systemVoiceName });
    emit('engine', { engine: 'system', reason: 'neural-error', message: error.message, voiceId, tabId });
    return { ok: true, engine: 'system' };
  }

  if (isStale(generation)) return { ok: true, stale: true };
  // A concurrent voice change can settle another voice's waiters; only start
  // once the engine really holds the requested voice.
  if (state.workerState !== 'ready' || state.voiceId !== voiceId) {
    try {
      await initNeural(voiceId, mode === 'neural', tabId);
    } catch (error) {
      if (isStale(generation)) return { ok: true, stale: true };
      if (mode === 'neural') {
        return { ok: false, error: `Không nạp được giọng neural: ${error.message}`, voiceId };
      }
      startSystem({ id, chunks, rate, tabId, voiceName: settings.systemVoiceName });
      emit('engine', { engine: 'system', reason: 'neural-error', voiceId, tabId });
      return { ok: true, engine: 'system' };
    }
    if (isStale(generation)) return { ok: true, stale: true };
    if (state.workerState !== 'ready' || state.voiceId !== voiceId) {
      startSystem({ id, chunks, rate, tabId, voiceName: settings.systemVoiceName });
      emit('engine', { engine: 'system', reason: 'neural-error', voiceId, tabId });
      return { ok: true, engine: 'system' };
    }
  }

  // Offscreen documents have no user activation of their own, so make sure the
  // AudioContext can actually start before promising neural playback.
  const context = getAudioContext();
  try {
    await Promise.race([context.resume(), new Promise((resolve) => setTimeout(resolve, 250))]);
  } catch {
    // reported below
  }

  if (isStale(generation)) return { ok: true, stale: true };

  if (context.state !== 'running') {
    startSystem({ id, chunks, rate, tabId, voiceName: settings.systemVoiceName });
    emit('engine', { engine: 'system', reason: 'audio-blocked', voiceId, tabId });
    return { ok: true, engine: 'system' };
  }

  startNeural({ id, chunks, rate, voiceId, tabId });
  emit('engine', { engine: 'neural', voiceId, tabId });
  return { ok: true, engine: 'neural' };
}

async function handleWarm(message) {
  const settings = settingsFrom(message);
  if (settings.engine === 'system') return { ok: true, skipped: 'system' };

  const voiceId = voiceOrDefault(settings.voiceId);
  if (!(await hasVoice(voiceId))) return { ok: true, skipped: 'not-downloaded' };

  initNeural(voiceId, false).catch(() => {});
  return { ok: true, warming: true, voiceId };
}

async function handleModelDownload(message) {
  const voiceId = voiceOrDefault(message.voiceId || settingsFrom(message).voiceId);
  await initNeural(voiceId, true);
  return { ok: true, voiceId, stored: await listStored() };
}

/**
 * Ask the worker to reset and wait for its ack (bounded): the abort of an
 * in-flight OPFS write settles before we delete the files back.
 */
function resetWorker(timeoutMs = RESET_TIMEOUT_MS) {
  // Pin the worker: failEngine() may swap in a fresh one while we wait, and the
  // temporary listener must stay on the instance we actually posted to.
  const worker = synthWorker;
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.removeEventListener('message', onMessage);
      resolve();
    };
    const onMessage = (event) => {
      if (event.data?.type === 'reset-done') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    worker.addEventListener('message', onMessage);
    worker.postMessage({ type: 'reset' });
  });
}

async function handleModelRemove(message) {
  const voiceId = voiceOrDefault(message.voiceId || settingsFrom(message).voiceId);
  if (state.active) stopPlayback({ silent: true });
  // A dead worker must not block the removal: resetWorker() times out.
  await resetWorker();
  // Nothing can finish an init whose model just disappeared: release the
  // callers instead of leaving them (and the keep-alive loop) hanging.
  settleAllPending(new Error('Đã xoá giọng neural'));
  if (state.voiceId === voiceId) {
    state.workerState = 'idle';
    state.voiceId = null;
    state.phase = null;
    state.progress = null;
    state.error = null;
  }
  await removeVoice(voiceId);
  emit('status', await buildStatus());
  return { ok: true, stored: await listStored() };
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== TARGET.OFFSCREEN) return false;

  const respond = (promise) => {
    promise
      .then((value) => sendResponse(value ?? { ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  };

  switch (message.type) {
    case MSG.SPEAK: {
      // Acknowledge immediately: warming/downloading can take minutes, and
      // holding the service worker's message port open for that long risks it
      // being torn down mid-flight. Progress and errors arrive as events.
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
    case MSG.STOP: {
      const activeTab = state.active?.tabId;
      // A tab that finishes sending STOP is the one that started playback; a
      // tab closing must not silence another tab's reading.
      if (message.tabId == null || activeTab == null || activeTab === message.tabId) {
        // Invalidate any Speak request that is still awaiting settings, the
        // model or an AudioContext resume: it must not start playing now.
        speakGeneration += 1;
        stopPlayback();
      }
      sendResponse({ ok: true });
      return false;
    }
    case MSG.STATUS:
      return respond(buildStatus());
    case MSG.WARM:
      return respond(handleWarm(message));
    case MSG.MODEL_DOWNLOAD:
      return respond(handleModelDownload(message));
    case MSG.MODEL_REMOVE:
      return respond(handleModelRemove(message));
    default:
      return false;
  }
});

// This document cannot read settings (no `chrome.storage` here), and the WARM
// that the service worker sends after creating us can arrive before this
// listener exists. Announcing ourselves makes the configure step deterministic;
// the boot() WARM in the service worker stays as a best-effort fast path.
chrome.runtime
  .sendMessage({ target: TARGET.BACKGROUND, type: MSG.HELLO })
  .catch(() => {});

