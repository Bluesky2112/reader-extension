// Service worker: lifecycle + message router + the native host port.
//
// MV3 offscreen documents do not expose `chrome.runtime.connectNative`: verified
// on Edge 159 over CDP, `typeof chrome.runtime.connectNative` is `'function'` in
// this worker and `'undefined'` inside offscreen.html (calling it throws). The
// native messaging port therefore lives HERE. The offscreen document keeps the
// AudioContext, the playback queue and the OS-voice fallback; it reaches the
// host only through runtime messages, and host frames that carry audio are
// relayed to it. Nothing is relayed to content scripts.
//
// Chrome terminates an idle service worker after ~30 s. What keeps this worker
// alive is the native messaging port it holds: a connected `connectNative` port
// keeps an MV3 worker alive (Chrome 105+). The offscreen document is therefore
// disposable - Chrome closes it ~30 s after it last played anything, and a new
// one is created on the next read, finding the port (and the loaded model)
// still warm. An open `runtime.connect` port does NOT keep a worker alive
// (Chrome 114+), so "readaloud-keepalive" below only reports the document's
// lifetime; it is not a lease on the worker and must not own the host.

import {
  CACHE_MSG,
  COMMANDS,
  CONTEXT_MSG,
  DEFAULTS,
  DEFAULT_VOICE_ID,
  ENGINES,
  EXPECTED_HOST_VERSION,
  EXPORT_LIMITS,
  EXPORT_MSG,
  MENU_IDS,
  MSG,
  PAUSE_DEFAULTS,
  PLAYBACK_MSG,
  TARGET,
  clampRate,
  engineOrDefault,
  evaluateHostVersion,
  speechOptionsFrom,
  voiceOrDefault,
} from './lib/constants.js';
import {
  HOST_NAME,
  PING_TIMEOUT_MS,
  PROTOCOL,
  RECONNECT_DELAYS_MS,
  isNativeUnavailableError,
  normaliseVoices,
} from './lib/native.js';
import { cleanText } from './lib/clean-text.js';
import { prepareSpeechText } from './lib/speech-rules.js';
import { migrateStoredSettings, settingsFromStorage } from './lib/settings.js';
import {
  WAV_BITS_PER_SAMPLE,
  WAV_CHANNELS,
  WAV_SAMPLE_RATE,
  base64ToBytes,
  buildWav,
  bytesToBase64,
  extractPcmFromWav,
  wavFilename,
} from './lib/wav.js';

const OFFSCREEN_PATH = 'offscreen.html';
const OFFSCREEN_URL = chrome.runtime.getURL(OFFSCREEN_PATH);
const EXTENSION_ROOT = chrome.runtime.getURL('');

// The offscreen document <-> service worker keep-alive port (see the header).
const KEEPALIVE_PORT = 'readaloud-keepalive';
// One tiny JSON frame every 20 s while a warm host port is open: a `status`
// round-trip proves the process still answers. The probe carries the same
// PING_TIMEOUT_MS deadline as the connect ping, so a host that accepted the port
// and then wedged is replaced by the reconnect backoff instead of sitting there
// looking warm. The native port, not this timer, is what keeps the worker alive;
// the UI's 35 s watchdog is only the last resort.
const HOST_PROBE_MS = 20_000;

// Voice ids that only ever existed in the removed Piper engine. A stored
// preference from an older install must not shadow the 25 VieNeu voices.
const LEGACY_VOICE_IDS = new Set(['vi_VN-vais1000-medium', 'vi_VN-vais1000', 'piper']);

// The offscreen document's `chrome` object exposes only `runtime` in MV3, so it
// cannot read `chrome.storage` itself. The service worker is the settings owner
// and attaches a snapshot to every message that needs one.
const NEEDS_SETTINGS = new Set([MSG.SPEAK, MSG.WARM, PLAYBACK_MSG.UPDATE]);

// The five right-click items. "Đọc đoạn đang chọn" and "Tải audio (.wav)" are
// enabled only when the focused tab reports a selection; pause/resume and stop
// are enabled while a read is active (see syncContextMenuState). Users can
// rebind the global shortcuts in chrome://extensions/shortcuts - the ids match
// manifest.commands.
const CONTEXT_MENUS = [
  { id: MENU_IDS.READ_SELECTION, title: 'Đọc đoạn đang chọn' },
  { id: MENU_IDS.READ_CLIPBOARD, title: 'Đọc từ clipboard' },
  { id: MENU_IDS.TOGGLE_PAUSE, title: 'Tạm dừng/Tiếp tục' },
  { id: MENU_IDS.STOP, title: 'Dừng đọc' },
  { id: MENU_IDS.EXPORT_SELECTION, title: 'Tải audio (.wav)' },
];

// Mirror of the offscreen playback state, updated from relayed events. It is
// what the context menu enable/disable rules and the toggle shortcut read; the
// offscreen document stays the source of truth when a command runs (see
// queryPlaybackSnapshot).
const playbackState = { active: false, state: 'idle', tabId: null };
const selectionByTab = new Map();
let focusedTabId = null;

// Messages that belong to the native transport. They are answered here and are
// never forwarded to the offscreen document.
const NATIVE_MESSAGES = new Set([
  MSG.NATIVE_CONNECT,
  MSG.NATIVE_SPEAK,
  MSG.NATIVE_STOP,
  MSG.NATIVE_VOICES,
  MSG.NATIVE_STATUS,
  MSG.NATIVE_WARM,
]);

// Settings snapshot: the documented DEFAULTS plus the TEXT2SPEAK-14 pause
// options (PAUSE_DEFAULTS). Both are stored in chrome.storage.sync; missing
// keys fall back to the defaults so older stored settings stay compatible.
const readSettings = async () => {
  const [base, pauses] = await Promise.all([
    chrome.storage.sync.get(DEFAULTS),
    chrome.storage.sync.get(PAUSE_DEFAULTS),
  ]);
  // Normalise every snapshot through the shared settings contract so legacy/
  // corrupt stored values can never reach the offscreen engine or host.
  return settingsFromStorage({ ...base, ...pauses });
};

const newRequestId = () => globalThis.crypto?.randomUUID?.() || `r${Date.now()}${Math.random()}`;

let creating = null;

// Whether the offscreen document was already asked to hold its silent tone for
// this document generation (see startAudioKeepAlive).
let audioKeepAliveRequested = false;

// ---------------------------------------------------------------------------
// Native host client (one port for the whole session)
// ---------------------------------------------------------------------------

const native = {
  port: null,
  // Set immediately before a disconnect we asked for (preload off, engine
  // system): disconnecting on purpose must not look like a crash to
  // onHostDisconnect(), which would relay `host disconnected` and reconnect.
  intentionalShutdown: false,
  state: 'idle', // idle | connecting | warming | ready | unavailable
  protocol: null,
  modelLoaded: false,
  // Version handshake (TEXT2SPEAK-17): reported in `pong` / `status` frames.
  hostVersion: null,
  hostBuild: null,
  // The "Host cũ" read-time toast is shown once per version, never per sentence.
  hostVersionNotified: false,
  voiceCache: null, // {voices, defaultVoice}
  lastError: null,
  // Deliberately survives a (re)connect: resetting it inside ensurePort() made
  // the backoff infinite (every retry looked like attempt #0). It is cleared in
  // onHostFrame(), i.e. only once the host actually answers a frame.
  attempts: 0,
  reconnectTimer: null,
  // Deadline for this port to answer `ping` (see armPingWatchdog); `null` when
  // no ping is outstanding.
  pingTimer: null,
  unavailable: false,
  // The request id of the speak that is currently streaming, so a disconnect
  // can tell the offscreen document which read just died.
  activeRequest: null,
};

const voiceWaiters = []; // resolvers waiting for the first list_voices answer
// request_id -> finish() for in-flight cache_stats / clear_cache round-trips.
const cacheWaiters = new Map();

function settleVoiceWaiters(payload) {
  while (voiceWaiters.length) {
    const resolve = voiceWaiters.shift();
    resolve(payload);
  }
}

function settleCacheWaiters(payload = { ok: false, error: 'host-disconnected' }) {
  const waiters = [...cacheWaiters.values()];
  cacheWaiters.clear();
  for (const finish of waiters) {
    try {
      finish(payload);
    } catch {
      // resolve() wrappers never throw; settle all waiters regardless.
    }
  }
}

function clearReconnect() {
  if (native.reconnectTimer) {
    clearTimeout(native.reconnectTimer);
    native.reconnectTimer = null;
  }
}

/**
 * Disconnect the port when the host does not answer `ping` within
 * `PING_TIMEOUT_MS`. A port can be created and then go silent (a wedged host, a
 * pipe that stopped working) without ever firing `onDisconnect`, which left the
 * read waiting for the UI's 35 s watchdog. Dropping the port makes the existing
 * `onHostDisconnect()` backoff run instead.
 */
function armPingWatchdog(port) {
  clearPingWatchdog();
  native.pingTimer = setTimeout(() => {
    native.pingTimer = null;
    if (native.port !== port) return; // a newer connection owns the channel now
    native.lastError = `Host không trả lời ping trong ${Math.round(PING_TIMEOUT_MS / 1000)} giây.`;
    try {
      port.disconnect(); // -> onHostDisconnect(): relay + backoff
    } catch {
      // Already gone: onDisconnect (if any) handles the rest.
    }
  }, PING_TIMEOUT_MS);
}

function clearPingWatchdog() {
  if (native.pingTimer) {
    clearTimeout(native.pingTimer);
    native.pingTimer = null;
  }
}

function ensurePort() {
  if (native.unavailable) return null;
  if (native.port) return native.port;

  let port;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch (error) {
    markUnavailable(String(error?.message || error));
    return null;
  }

  native.port = port;
  native.state = 'connecting';
  native.protocol = null;
  native.lastError = null;
  native.modelLoaded = false;
  native.intentionalShutdown = false;
  native.hostVersion = null;
  native.hostBuild = null;
  native.hostVersionNotified = false;

  port.onMessage.addListener(onHostFrame);
  port.onDisconnect.addListener(onHostDisconnect);

  // Every connect starts with a ping: a silent process is not a healthy one, and
  // the deadline is what makes that claim true instead of aspirational.
  armPingWatchdog(port);
  postHost({ type: 'ping', request_id: newRequestId() });
  return port;
}

function postHost(payload) {
  const port = native.port;
  if (!port) return false;
  try {
    port.postMessage(payload);
    return true;
  } catch (error) {
    native.lastError = String(error?.message || error);
    console.warn('[tts] host post failed', payload?.type, native.lastError);
    return false;
  }
}

/**
 * Evaluate the reported host version against MIN_HOST_VERSION. `unknown`
 * before the host has answered anything (so a not-yet-connected port does not
 * raise a false "host cũ" banner).
 */
function hostVersionFields() {
  const version = hostVersionState();
  const known = Boolean(native.hostVersion) || native.protocol !== null;
  if (!known) {
    return {
      hostVersion: null,
      hostBuild: native.hostBuild || null,
      expectedHostVersion: version.expectedVersion,
      hostVersionStatus: 'unknown',
      hostOutdated: false,
    };
  }
  return {
    hostVersion: version.hostVersion || null,
    hostBuild: native.hostBuild || null,
    expectedHostVersion: version.expectedVersion,
    hostVersionStatus: version.status,
    hostOutdated: version.outdated,
  };
}

function hostVersionState() {
  return evaluateHostVersion(native.hostVersion, EXPECTED_HOST_VERSION);
}

/** Remember `host_version` / `host_build` from a host frame (missing fields = old host). */
function rememberHostVersion(message) {
  let changed = false;
  if (message && typeof message.host_version === 'string' && message.host_version.trim()) {
    const next = message.host_version.trim();
    if (next !== native.hostVersion) {
      native.hostVersion = next;
      changed = true;
    }
  }
  if (message && typeof message.host_build === 'string' && message.host_build.trim()) {
    const next = message.host_build.trim();
    if (next !== native.hostBuild) {
      native.hostBuild = next;
      changed = true;
    }
  }
  if (changed) native.hostVersionNotified = false;
  return changed;
}

function hostVersionNotice(version) {
  const expected = `≥ ${version.expectedVersion}`;
  if (version.status === 'missing') {
    return `Host cũ — cần cập nhật (host không báo phiên bản, cần ${expected}). Chạy scripts\\update-host.ps1 rồi Reload extension.`;
  }
  if (version.status === 'invalid') {
    return `Host cũ — cần cập nhật (phiên bản host "${version.hostVersion}" không hợp lệ, cần ${expected}). Chạy scripts\\update-host.ps1.`;
  }
  return `Host cũ — cần cập nhật (host ${version.hostVersion}, cần ${expected}). Chạy scripts\\update-host.ps1.`;
}

/** The browser has no usable host: give up for this session (no retries). */
function markUnavailable(reason) {
  // A running WAV export cannot finish without the host: fail it clearly.
  if (exportJob) {
    abortExport(exportJob, 'NATIVE_UNAVAILABLE', 'Native host không còn khả dụng khi đang xuất WAV.', {
      stopHost: false,
    });
  }
  native.unavailable = true;
  native.state = 'unavailable';
  native.lastError = reason || 'native-unavailable';
  native.modelLoaded = false;
  native.protocol = null;
  native.intentionalShutdown = false;
  clearReconnect();
  clearPingWatchdog();
  settleCacheWaiters({ ok: false, error: native.lastError || 'host-disconnected' });

  const dying = native.activeRequest;
  native.activeRequest = null;
  try {
    native.port?.disconnect();
  } catch {
    // already gone
  }
  native.port = null;
  native.voiceCache = null;

  settleVoiceWaiters({ ok: false, voices: [], defaultVoice: DEFAULT_VOICE_ID, error: native.lastError });
  if (dying) {
    relayHostFrame({
      ok: false,
      request_id: dying,
      error: { code: 'NATIVE_UNAVAILABLE', message: native.lastError },
    });
  }
  relayEvent({ type: 'engine', engine: 'system', reason: 'native-unavailable', message: native.lastError });
  relayEvent({ type: 'host', state: 'unavailable', message: native.lastError });
}

function onHostDisconnect() {
  const message = chrome.runtime.lastError?.message || '';
  clearPingWatchdog();
  settleCacheWaiters({ ok: false, error: native.lastError || 'host-disconnected' });
  native.port = null;
  native.modelLoaded = false;
  native.protocol = null;
  native.hostVersion = null;
  native.hostBuild = null;
  native.hostVersionNotified = false;

  // Consume the flag first. A disconnect we asked for is not a crash: no
  // `host disconnected` relay, no HOST_CRASHED frame, no backoff. A "not
  // found"/"forbidden" error still falls through: the host really is missing.
  const intentional = native.intentionalShutdown;
  native.intentionalShutdown = false;
  if (intentional && !isNativeUnavailableError(message)) {
    clearReconnect();
    native.state = 'idle';
    return;
  }

  if (isNativeUnavailableError(message)) {
    // "not found" / "forbidden": the host is not installed (or the extension id
    // does not match allowed_origins). Retrying cannot fix that this session.
    markUnavailable(message);
    return;
  }

  if (native.unavailable) return;

  // A WAV export streaming over this port cannot continue after a crash.
  if (exportJob) {
    abortExport(exportJob, 'HOST_CRASHED', 'Native host ngắt kết nối khi đang xuất WAV.', {
      stopHost: false,
    });
  }

  native.state = 'connecting';
  relayEvent({ type: 'host', state: 'disconnected', message });

  // A read that was streaming is over: tell the offscreen document so it can
  // keep what was played, fall back to the OS voice or surface the error, then
  // decide about a retry.
  const crashed = native.activeRequest;
  native.activeRequest = null;
  if (crashed) {
    relayHostFrame({
      ok: false,
      request_id: crashed,
      error: { code: 'HOST_CRASHED', message: message || 'Native host ngắt kết nối.' },
    });
  }

  scheduleReconnect();
}

function scheduleReconnect() {
  if (native.unavailable || native.reconnectTimer) return;
  if (native.attempts >= RECONNECT_DELAYS_MS.length) {
    markUnavailable('host-crash');
    return;
  }
  const delay = RECONNECT_DELAYS_MS[native.attempts];
  native.attempts += 1;
  native.reconnectTimer = setTimeout(() => {
    native.reconnectTimer = null;
    ensurePort();
  }, delay);
}

/** Relay a host frame to the offscreen document. Playback lives there. */
function relayHostFrame(frame) {
  chrome.runtime
    .sendMessage({ target: TARGET.OFFSCREEN, type: MSG.NATIVE_FRAME, frame })
    .catch(() => {
      // No offscreen document (or it was just closed): there is nothing to play.
    });
}

function onHostFrame(message) {
  if (!message || typeof message !== 'object') return;

  // Any well-formed frame - including a protocol error - proves the host
  // process is alive: the reconnect budget starts over and any outstanding ping
  // or `status` probe deadline is satisfied. Only a silent port trips it.
  native.attempts = 0;
  clearPingWatchdog();

  // Cache protocol replies (including ok:false errors) answer the popup directly
  // and must never be relayed to the offscreen document as read frames/errors.
  if (typeof message.request_id === 'string' && cacheWaiters.has(message.request_id)) {
    const finish = cacheWaiters.get(message.request_id);
    cacheWaiters.delete(message.request_id);
    finish(message);
    return;
  }

  // WAV export frames (TEXT2SPEAK-19): intercept before anything else so they
  // are collected here and NEVER relayed to the offscreen player.
  if (
    exportJob &&
    message.request_id === exportJob.requestId &&
    (message.ok === false || 'audio_b64' in message || message.done === true)
  ) {
    handleExportFrame(message);
    return;
  }

  if (message.type === 'pong') {
    rememberHostVersion(message);
    if (message.protocol !== PROTOCOL) {
      native.lastError = `Host giao thức ${message.protocol}, extension cần ${PROTOCOL}`;
      relayEvent({
        type: 'engine',
        engine: 'system',
        reason: 'native-error',
        message: 'Bộ đọc VieNeu cũ hơn extension - chạy lại install.ps1.',
      });
      markUnavailable(native.lastError);
      return;
    }
    native.protocol = message.protocol;
    if (native.state === 'connecting') native.state = native.modelLoaded ? 'ready' : 'warming';
    relayEvent({
      type: 'host',
      state: native.state,
      protocol: native.protocol,
      modelLoaded: native.modelLoaded,
      ...hostVersionFields(),
    });
    return;
  }

  // Any well-formed frame proves the host is alive and the model can be used.
  if (message.ok === true && native.state === 'connecting') native.state = 'warming';

  if (Array.isArray(message.voices)) {
    native.voiceCache = normaliseVoices(message);
    settleVoiceWaiters({ ok: true, ...native.voiceCache });
    relayEvent({
      type: 'voices',
      defaultVoice: native.voiceCache.defaultVoice,
      count: native.voiceCache.voices.length,
    });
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
    relayEvent({
      type: 'host',
      state: native.state,
      modelLoaded: native.modelLoaded,
      ...hostVersionFields(),
    });
  }

  // Audio/done frames belong to the offscreen document: it owns the player, the
  // `seq` inbox and the decode chain.
  if ('audio_b64' in message || message.done === true) {
    if (message.done === true && message.request_id === native.activeRequest) native.activeRequest = null;
    relayHostFrame(message);
  }
}

function onHostError(message) {
  const code = message.error?.code || 'SYNTH_FAILED';
  const text = message.error?.message || 'Bộ đọc VieNeu gặp lỗi.';
  // A host error answering the active WAV export belongs to the export job and
  // must not be relayed to the offscreen player.
  if (exportJob && message.request_id === exportJob.requestId) {
    abortExport(
      exportJob,
      code,
      code === 'CANCELLED' ? 'Đã hủy xuất WAV.' : message.error?.message || 'Bộ đọc VieNeu gặp lỗi khi xuất WAV.',
      { stopHost: false },
    );
    return;
  }
  // Never swallow a host error: the request id and the code are what make a
  // reported bug diagnosable from the worker console. CANCELLED is the answer to
  // a stop we asked for, so logging it would bury the real failures.
  if (code !== 'CANCELLED') {
    console.error('[tts] host error', message.request_id || '(none)', code, text);
  }

  if (message.request_id && message.request_id === native.activeRequest) native.activeRequest = null;

  if (code === 'MODEL_MISSING' || code === 'VOICES_MISSING' || code === 'LICENSE_REFUSED') {
    // Host-level failures: surface them even when no read is active.
    relayEvent({ type: 'engine', engine: 'system', reason: 'native-error', message: text, code });
  } else if (!message.request_id) {
    relayEvent({ type: 'host', state: native.state, message: text, code });
  }

  // A frame that answers a speak/stop still has to reach the offscreen document:
  // it decides between the OS voice, a retry and a toast.
  if (message.request_id) relayHostFrame(message);
}

/** Run a `list_voices` round-trip, or answer from the cache. Never throws. */
function requestVoices(timeoutMs = 5_000) {
  if (native.voiceCache) return Promise.resolve({ ok: true, ...native.voiceCache });

  const failed = (error) => ({
    ok: false,
    voices: [],
    defaultVoice: DEFAULT_VOICE_ID,
    error: error || native.lastError || 'Host chưa cài',
  });

  if (!ensurePort()) return Promise.resolve(failed());

  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };
    const timer = setTimeout(() => finish(failed('Host không trả lời')), timeoutMs);
    voiceWaiters.push(finish);
    if (!postHost({ type: 'list_voices', request_id: newRequestId() })) {
      finish(failed('Không gửi được yêu cầu tới host'));
    }
  });
}

/** Run one cache protocol round-trip (`cache_stats` / `clear_cache`). Never throws. */
function requestHostCache(hostType, timeoutMs = 5_000) {
  const fail = (error) => ({
    ok: false,
    error: error || native.lastError || 'Host chưa sẵn sàng.',
  });

  if (!ensurePort()) return Promise.resolve(fail(native.lastError || 'Chưa kết nối được bộ đọc VieNeu.'));

  return new Promise((resolve) => {
    let settled = false;
    const requestId = newRequestId();
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cacheWaiters.delete(requestId);
      resolve(
        payload && typeof payload === 'object'
          ? payload
          : { ok: false, error: 'Phản hồi host không hợp lệ.' },
      );
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'Host không trả lời.' }), timeoutMs);
    cacheWaiters.set(requestId, finish);
    const request =
      hostType === 'clear_cache'
        ? { type: 'clear_cache', request_id: requestId }
        : { type: 'cache_stats', request_id: requestId };
    if (!postHost(request)) {
      finish({ ok: false, error: native.lastError || 'Không gửi được yêu cầu tới host.' });
    }
  });
}

function nativeStatusPayload() {
  return {
    ok: true,
    available: !native.unavailable,
    state: native.state,
    protocol: native.protocol,
    modelLoaded: native.modelLoaded,
    voices: native.voiceCache?.voices.length || 0,
    defaultVoice: native.voiceCache?.defaultVoice || null,
    lastError: native.lastError,
    ...hostVersionFields(),
  };
}

// ---------------------------------------------------------------------------
// Offscreen document helpers
// ---------------------------------------------------------------------------

async function hasOffscreenDocument() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [OFFSCREEN_URL],
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreen() {
  if (await hasOffscreenDocument()) return;
  if (creating) return creating;

  creating = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['AUDIO_PLAYBACK', 'CLIPBOARD'],
      justification: 'Đọc văn bản thành tiếng bằng âm thanh của extension và đọc clipboard khi người dùng yêu cầu.',
    })
    .catch((error) => {
      // A parallel create can race with this one; that is harmless.
      if (!String(error?.message || error).includes('Only a single offscreen')) throw error;
    })
    .finally(() => {
      creating = null;
    });

  return creating;
}

async function closeOffscreen() {
  try {
    if (await hasOffscreenDocument()) await chrome.offscreen.closeDocument();
  } catch {
    // already gone
  }
}

async function forwardToEngine(message, tabId) {
  const payload = { ...message, target: TARGET.OFFSCREEN, tabId };
  if (NEEDS_SETTINGS.has(message.type)) payload.settings = await readSettings();
  let lastError = null;

  // createDocument() resolves before the new document's listeners exist, so the
  // first send can race the offscreen script ("Could not establish connection.
  // Receiving end does not exist."). Retry that specific failure only: 5 tries
  // ~120 ms apart, i.e. at most ~0.5 s on the very first click.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await ensureOffscreen();
    try {
      const response = await chrome.runtime.sendMessage(payload);
      return response ?? { ok: true };
    } catch (error) {
      lastError = error;
      const text = String(error?.message || error);
      // Retry only the connection-establishment race. A "message port closed"
      // means the receiver died mid-call; retrying would just repeat the work.
      if (!/Receiving end does not exist|Could not establish connection/i.test(text)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }

  throw lastError || new Error('Không kết nối được audio host');
}

/**
 * Send one message to the offscreen document with the same connect-race retry
 * as forwardToEngine() (its listener may not exist yet right after
 * createDocument()). Used by the TEXT2SPEAK-19 WAV Blob staging protocol.
 */
async function sendToAudioDocument(payload) {
  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await ensureOffscreen();
    try {
      const response = await chrome.runtime.sendMessage(payload);
      return response ?? { ok: true };
    } catch (error) {
      lastError = error;
      const text = String(error?.message || error);
      if (!/Receiving end does not exist|Could not establish connection/i.test(text)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }
  throw lastError || new Error('Không kết nối được audio host');
}

/**
 * Stream the finished WAV bytes to the offscreen document as base64 chunks
 * (1.5 MiB each, divisible by 3 so no padding inside a chunk), which builds a
 * Blob and returns a `blob:` URL. Avoids Chrome's ~2 MB data-URL IPC limit.
 */
const BLOB_CHUNK_BYTES = 0x180000;

async function createWavBlobUrl(wavBytes) {
  const id = newRequestId();
  const started = await sendToAudioDocument({
    target: TARGET.OFFSCREEN,
    type: EXPORT_MSG.BLOB_START,
    id,
  });
  if (!started || started.ok === false) {
    throw new Error(started?.error || 'Không khởi tạo được bộ đệm WAV.');
  }

  let index = 0;
  for (let offset = 0; offset < wavBytes.length; offset += BLOB_CHUNK_BYTES) {
    const slice = wavBytes.subarray(offset, Math.min(offset + BLOB_CHUNK_BYTES, wavBytes.length));
    const response = await sendToAudioDocument({
      target: TARGET.OFFSCREEN,
      type: EXPORT_MSG.BLOB_CHUNK,
      id,
      index,
      bytes_b64: bytesToBase64(slice),
    });
    if (!response || response.ok === false) {
      throw new Error(response?.error || 'Không chuyển được dữ liệu WAV.');
    }
    index += 1;
  }

  const commit = await sendToAudioDocument({
    target: TARGET.OFFSCREEN,
    type: EXPORT_MSG.BLOB_COMMIT,
    id,
  });
  if (!commit || commit.ok === false || typeof commit.url !== 'string' || !commit.url) {
    throw new Error(commit?.error || 'Không tạo được tệp WAV để tải.');
  }
  return commit.url;
}

function relayEvent(event) {
  if (!event || typeof event !== 'object') return;
  trackPlaybackEvent(event);
  const { tabId, ...payload } = event;
  const outgoing = { target: TARGET.UI, ...payload };

  if (typeof tabId === 'number' && tabId >= 0) {
    chrome.tabs.sendMessage(tabId, outgoing).catch(() => {});
  }
  // The popup (when open) receives the same event through the runtime channel.
  chrome.runtime.sendMessage(outgoing).catch(() => {});
}

/**
 * Stop the host and forget its state: `preload:false`, `engine:'system'` or a
 * host that will never work. This is the only way the ~600-900 MB are returned;
 * closing the audio document must never be enough on its own.
 */
function disconnectHost() {
  if (exportJob) {
    abortExport(exportJob, 'HOST_STOPPED', 'Đã dừng native host khi đang xuất WAV.', {
      stopHost: false,
    });
  }
  clearReconnect();
  clearPingWatchdog();
  const port = native.port;
  // Flag it before disconnecting: `disconnect()` fires onHostDisconnect()
  // asynchronously, and that handler must recognise this as deliberate.
  native.intentionalShutdown = Boolean(port);
  try {
    port?.disconnect();
  } catch {
    // already gone
  }
  native.port = null;
  native.modelLoaded = false;
  native.protocol = null;
  native.hostVersion = null;
  native.hostBuild = null;
  native.hostVersionNotified = false;
  native.voiceCache = null;
  native.state = 'idle';
  native.lastError = null;
  native.activeRequest = null;
  settleVoiceWaiters({ ok: false, voices: [], defaultVoice: DEFAULT_VOICE_ID, error: 'host-disconnected' });
  settleCacheWaiters({ ok: false, error: 'host-disconnected' });
  // The next warm may target a fresh offscreen document, which needs the tone
  // started again.
  audioKeepAliveRequested = false;
}

/**
 * Ask the offscreen document to start its inaudible keep-alive tone. The tone is
 * opportunistic/legacy and measured NOT to hold the offscreen document open
 * (Chrome still closes it ~30 s after the last sound) nor the host: the native
 * port is what keeps the host and its model warm. Starting the tone only leaves
 * the audio graph of a document that is still alive warm, which is why it is
 * best-effort. It reads the preload setting from the snapshot forwardToEngine
 * attaches. Guarded: the offscreen handleWarm() itself calls back with
 * NATIVE_WARM -> warmEngine(), and without this flag the two would ping-pong
 * forever.
 */
async function startAudioKeepAlive() {
  if (audioKeepAliveRequested) return;
  audioKeepAliveRequested = true;
  try {
    await forwardToEngine({ type: MSG.WARM }, null);
  } catch {
    // The document was not up; the next warm (or the next read) tries again.
    audioKeepAliveRequested = false;
  }
}

// ---------------------------------------------------------------------------
// Warm-up ("bấm là đọc ngay")
// ---------------------------------------------------------------------------

/**
 * Make sure the audio document exists (the AudioContext and the keep-alive tone
 * live there), then wake the host directly - the worker owns the port.
 */
async function warmEngine() {
  const settings = { ...DEFAULTS, ...(await readSettings()) };
  const mode = engineOrDefault(settings.engine);

  // The offscreen document is what plays the audio and what holds the keepalive
  // port, so it must exist even when the host is unavailable.
  try {
    await ensureOffscreen();
  } catch (error) {
    console.warn('[tts] could not create the offscreen document', error);
  }

  if (mode === 'system' || settings.preload === false) {
    return { ok: true, skipped: mode === 'system' ? 'system' : 'preload-off' };
  }

  if (!ensurePort()) {
    return {
      ok: false,
      unavailable: true,
      error: native.lastError || 'Chưa cài bộ đọc VieNeu (chạy install.ps1).',
    };
  }

  // The tone is opportunistic/legacy and measured not to hold the offscreen
  // document or the host (the native port keeps the host); it only leaves the
  // audio graph of a document that happens to still be alive warm.
  startAudioKeepAlive();

  if (!native.voiceCache) postHost({ type: 'list_voices', request_id: newRequestId() });
  if (!native.modelLoaded) {
    postHost({ type: 'warm', request_id: newRequestId() });
    native.state = 'warming';
    relayEvent({ type: 'host', state: native.state });
    // `warm` acknowledges before the model is loaded; only a `status` frame
    // reports `model_loaded`. Poll a few times so the popup/E2E indicator turns
    // "ready" seconds after the load instead of at the next 20 s probe.
    for (const delay of [1_000, 3_000, 6_000]) {
      setTimeout(() => {
        if (native.port && !native.modelLoaded) postHost({ type: 'status', request_id: newRequestId() });
      }, delay);
    }
  }

  return { ok: true, warming: !native.modelLoaded, state: native.state };
}

/** Status for the popup: host state from here, playback state from offscreen. */
async function handleStatus() {
  let engine = 'system';
  let active = null;

  // A `status` round-trip is what reports `model_loaded`; ask once per poll so
  // the answer is at most one popup refresh stale.
  if (native.port && !native.modelLoaded) postHost({ type: 'status', request_id: newRequestId() });

  if (await hasOffscreenDocument()) {
    try {
      const response = await chrome.runtime.sendMessage({
        target: TARGET.OFFSCREEN,
        type: MSG.STATUS,
        native: nativeStatusPayload(),
      });
      if (response && response.ok !== false) {
        engine = response.engine || engine;
        active = response.active ?? null;
      }
    } catch {
      // The document went away between the check and the send.
    }
  }

  const payload = nativeStatusPayload();
  return {
    ok: true,
    engine,
    hostState: native.unavailable ? 'unavailable' : native.state,
    host: native.port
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
      available: payload.available,
      state: payload.state,
      modelLoaded: payload.modelLoaded,
      defaultVoice: payload.defaultVoice,
      voices: payload.voices,
      lastError: payload.lastError,
      hostVersion: payload.hostVersion,
      hostBuild: payload.hostBuild,
      expectedHostVersion: payload.expectedHostVersion,
      hostVersionStatus: payload.hostVersionStatus,
      hostOutdated: payload.hostOutdated,
    },
    active,
  };
}

// ---------------------------------------------------------------------------
// Context menu, global shortcuts and clipboard reading
// ---------------------------------------------------------------------------

function trackPlaybackEvent(event) {
  if (event.type === 'playback') {
    if (event.state === 'playing' || event.state === 'paused') {
      playbackState.active = true;
      playbackState.state = event.state;
      playbackState.tabId = event.tabId ?? playbackState.tabId;
      syncContextMenuState();
    } else if (event.state === 'idle') {
      resetPlaybackState();
    }
    return;
  }
  if (event.type === 'stopped' || event.type === 'ended' || event.type === 'error') {
    if (playbackState.active) resetPlaybackState();
  }
}

function resetPlaybackState() {
  playbackState.active = false;
  playbackState.state = 'idle';
  playbackState.tabId = null;
  syncContextMenuState();
}

function currentSelectionState() {
  if (focusedTabId != null) return selectionByTab.get(focusedTabId) === true;
  for (const selected of selectionByTab.values()) if (selected) return true;
  return false;
}

function contextMenuEnabledState() {
  const reading = playbackState.active;
  return {
    [MENU_IDS.READ_SELECTION]: currentSelectionState(),
    [MENU_IDS.READ_CLIPBOARD]: true,
    [MENU_IDS.TOGGLE_PAUSE]: reading,
    [MENU_IDS.STOP]: reading,
    [MENU_IDS.EXPORT_SELECTION]: currentSelectionState(),
  };
}

function updateMenuItem(id, enabled) {
  try {
    const result = chrome.contextMenus.update(id, { enabled });
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch {
    // The menu item has not been created yet (fresh worker before boot()).
  }
}

function syncContextMenuState() {
  const states = contextMenuEnabledState();
  for (const item of CONTEXT_MENUS) {
    updateMenuItem(item.id, states[item.id] !== false);
  }
}

/**
 * Create the five right-click items. Called from boot() (onInstalled/onStartup):
 * removeAll first makes a reload idempotent and avoids duplicate-id errors.
 */
export function setupContextMenus() {
  let created = false;
  const create = () => {
    if (created) return;
    created = true;
    for (const item of CONTEXT_MENUS) {
      try {
        chrome.contextMenus.create({
          id: item.id,
          title: item.title,
          contexts: ['all'],
        });
      } catch (error) {
        console.warn('[tts] could not create context menu item', item.id, error);
      }
    }
    syncContextMenuState();
  };

  try {
    const result = chrome.contextMenus.removeAll(() => create());
    if (result && typeof result.then === 'function') result.then(create, create);
  } catch {
    create();
  }
}

async function sendToTab(tabId, message, options) {
  if (typeof tabId !== 'number' || tabId < 0) return false;
  try {
    // Existing callers pass no options (broadcast to the tab's frames as before);
    // frame-targeted commands pass `{ frameId }` so only that frame handles them.
    if (options === undefined) await chrome.tabs.sendMessage(tabId, message);
    else await chrome.tabs.sendMessage(tabId, message, options);
    return true;
  } catch {
    // No content script in that tab (chrome:// page, closed tab, ...).
    return false;
  }
}

async function showTabToast(tabId, message, duration = 4000) {
  if (typeof tabId !== 'number' || !message) return false;
  return sendToTab(tabId, { target: TARGET.UI, type: 'toast', message, duration });
}

async function resolveTab(tab) {
  if (tab && typeof tab.id === 'number') return tab;
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tabs?.[0] || null;
  } catch {
    return null;
  }
}

/** Read the clipboard through the offscreen document (navigator.clipboard / paste). */
export async function readClipboardText() {
  try {
    const response = await forwardToEngine({ type: CONTEXT_MSG.READ_CLIPBOARD }, null);
    if (!response || response.ok === false) {
      return {
        ok: false,
        code: response?.code || 'CLIPBOARD_BLOCKED',
        error: response?.error || 'Trình duyệt không cho đọc clipboard.',
      };
    }
    return { ok: true, text: typeof response.text === 'string' ? response.text : '' };
  } catch (error) {
    return { ok: false, code: 'CLIPBOARD_BLOCKED', error: String(error?.message || error) };
  }
}

/**
 * Read the clipboard and hand the text to the tab's content script, which runs
 * it through the same startReading() -> MSG.SPEAK pipeline as the floating
 * button. Empty/blocked clipboards surface a toast in the page.
 */
export async function readClipboardAndSpeak(tabId, targetTab) {
  let id = tabId;
  if (typeof id !== 'number' && targetTab && typeof targetTab.id === 'number') id = targetTab.id;
  if (typeof id !== 'number') {
    const resolved = await resolveTab(null);
    id = resolved?.id;
  }

  const result = await readClipboardText();
  if (!result.ok) {
    await showTabToast(
      id,
      'Không đọc được clipboard: trình duyệt đang chặn hoặc chưa cấp quyền đọc clipboard.',
      5000,
    );
    return { ok: false, code: 'CLIPBOARD_BLOCKED' };
  }

  const text = result.text.trim();
  if (!text) {
    await showTabToast(id, 'Clipboard trống - hãy sao chép văn bản trước khi đọc.', 5000);
    return { ok: false, code: 'CLIPBOARD_EMPTY' };
  }

  const delivered = await sendToTab(id, {
    target: TARGET.UI,
    type: 'command',
    action: 'read-text',
    text: result.text,
  });
  return { ok: delivered, delivered };
}

async function queryPlaybackSnapshot() {
  const canCheck = typeof chrome.runtime.getContexts === 'function';
  if (canCheck && !(await hasOffscreenDocument())) {
    resetPlaybackState();
    return { ...playbackState };
  }
  if (!canCheck) return { ...playbackState };

  try {
    const response = await chrome.runtime.sendMessage({
      target: TARGET.OFFSCREEN,
      type: MSG.STATUS,
      native: nativeStatusPayload(),
    });
    if (response && response.ok !== false) {
      const active = response.active;
      playbackState.active = Boolean(active);
      playbackState.state = active ? (active.state === 'paused' ? 'paused' : 'playing') : 'idle';
      playbackState.tabId = active?.tabId ?? null;
      syncContextMenuState();
    }
  } catch {
    // The document went away between the check and the send: keep the snapshot.
  }
  return { ...playbackState };
}

// ---------------------------------------------------------------------------
// WAV export (TEXT2SPEAK-19)
// ---------------------------------------------------------------------------
//
// The native port lives here, so the export collector lives here too (not in
// the offscreen document, which Chrome can close after ~30 s idle and which
// only plays live audio). The host streams the same 48 kHz / 16-bit / mono WAV
// frames used for playback, answering `speak`; frames for the export request
// id are intercepted in onHostFrame() BEFORE relayHostFrame() and never reach
// the player. Each frame's header is stripped, its PCM bytes are concatenated
// in `seq` order (pauses are baked into the PCM by the host, so they survive
// byte-for-byte) and one canonical header is written over the merged PCM
// before chrome.downloads.download() saves a safe, text-free filename.
//
// The host has a single synthesis slot: starting an export stops current
// playback with a toast, and a new read/stop cancels an in-progress export with
// a clear error. Text is never logged, put in a filename, or included in an
// error message.

let exportJob = null;
// Guards the async setup window (settings read + playback stop) so two quick
// clicks cannot both start an export.
let exportStarting = false;

function abortExport(job, code, errorText, { stopHost = false } = {}) {
  if (!job || job.finished) return;
  job.finished = true;
  if (job.timer) clearTimeout(job.timer);
  job.timer = null;
  if (exportJob === job) exportJob = null;
  job.pcmChunks = [];
  job.pending.clear();
  if (stopHost) postHost({ type: 'stop', request_id: job.requestId });
  relayEvent({
    type: 'export',
    state: 'error',
    code,
    error: errorText,
    tabId: job.tabId,
  });
}

async function finalizeExport(job) {
  if (!job || job.finished) return;
  job.finished = true;
  if (job.timer) clearTimeout(job.timer);
  job.timer = null;
  if (exportJob === job) exportJob = null;

  try {
    if (!job.pcmChunks.length || job.pcmBytes === 0) {
      relayEvent({
        type: 'export',
        state: 'error',
        code: 'NO_AUDIO',
        error: 'Không nhận được dữ liệu audio từ bộ đọc VieNeu.',
        tabId: job.tabId,
      });
      return;
    }
    const wav = buildWav(job.pcmChunks, {
      sampleRate: WAV_SAMPLE_RATE,
      channels: WAV_CHANNELS,
      bitsPerSample: WAV_BITS_PER_SAMPLE,
    });
    const filename = wavFilename(new Date());
    const url = await createWavBlobUrl(wav);
    await chrome.downloads.download({
      url,
      filename,
      saveAs: false,
      conflictAction: 'uniquify',
    });
    relayEvent({ type: 'export', state: 'done', filename, tabId: job.tabId });
  } catch (error) {
    relayEvent({
      type: 'export',
      state: 'error',
      code: 'DOWNLOAD_FAILED',
      error: `Không tải được tệp WAV: ${String(error?.message || error)}`,
      tabId: job.tabId,
    });
  } finally {
    job.pcmChunks = [];
    job.pending.clear();
  }
}

function handleExportFrame(message) {
  const job = exportJob;
  if (!job || job.finished || message.request_id !== job.requestId) return;

  if (message.ok === false) {
    const code = message.error?.code || 'SYNTH_FAILED';
    const text =
      code === 'CANCELLED'
        ? 'Đã hủy xuất WAV.'
        : message.error?.message || 'Bộ đọc VieNeu gặp lỗi khi xuất WAV.';
    abortExport(job, code, text, { stopHost: false });
    return;
  }

  if ('audio_b64' in message) {
    const seq = Number.isInteger(message.seq) ? message.seq : job.nextSeq;
    job.pending.set(seq, message);

    // Drain in `seq` order from nextSeq; a missing seq simply appends, and an
    // out-of-order frame waits for the gap to fill (host sends in order).
    while (job.pending.has(job.nextSeq)) {
      const frame = job.pending.get(job.nextSeq);
      job.pending.delete(job.nextSeq);
      job.nextSeq += 1;
      let pcm;
      try {
        const bytes = base64ToBytes(String(frame.audio_b64 ?? ''));
        pcm = extractPcmFromWav(bytes, {
          sampleRate: WAV_SAMPLE_RATE,
          channels: WAV_CHANNELS,
          bitsPerSample: WAV_BITS_PER_SAMPLE,
        });
      } catch {
        abortExport(job, 'BAD_FRAME', 'Dữ liệu WAV từ host không hợp lệ.', { stopHost: true });
        return;
      }
      job.pcmChunks.push(pcm);
      job.pcmBytes += pcm.length;
      if (job.pcmBytes > EXPORT_LIMITS.maxBytes) {
        abortExport(
          job,
          'TOO_LARGE',
          `Tệp WAV vượt quá giới hạn ${Math.round(EXPORT_LIMITS.maxBytes / (1024 * 1024))} MB - hãy chọn đoạn ngắn hơn.`,
          { stopHost: true },
        );
        return;
      }
    }
  }

  if (message.done === true) {
    job.doneSeen = true;
  }

  // Only finalize once every buffered frame has been drained (normally the
  // done frame arrives alone after all audio frames, in order).
  if (job.doneSeen && !job.finished && job.pending.size === 0) {
    finalizeExport(job);
  }
}

const EXPORT_PORT_ERROR =
  'Chưa kết nối được bộ đọc VieNeu (native host chưa cài hoặc chưa sẵn sàng). Giọng hệ điều hành không xuất được tệp WAV - hãy chạy install.ps1 / scripts\\update-host.ps1 rồi thử lại.';

async function startExport(message, sender) {
  const tabId = sender?.tab?.id ?? message?.tabId ?? null;
  const busy = () => ({
    ok: false,
    code: 'EXPORT_BUSY',
    error: 'Đang xuất tệp WAV khác - hãy chờ xong rồi thử lại.',
  });

  if (exportJob || exportStarting) return busy();

  const rawText = String(message?.text ?? '').trim();
  if (!rawText) {
    return { ok: false, code: 'EMPTY_TEXT', error: 'Không có văn bản để xuất WAV.' };
  }
  // Cheap raw-input guard: content.js already cuts to 3000, so only a direct
  // sender with a huge raw string is rejected here (existing TOO_LONG path).
  if (rawText.length > EXPORT_LIMITS.maxChars) {
    return {
      ok: false,
      code: 'TOO_LONG',
      error: `Văn bản quá dài để xuất WAV (tối đa ${EXPORT_LIMITS.maxChars.toLocaleString('vi-VN')} ký tự). Hãy chọn đoạn ngắn hơn.`,
    };
  }

  exportStarting = true;
  try {
    const settings = await readSettings();
    if (exportJob) return busy();

    const mode = engineOrDefault(settings.engine);
    if (mode === 'system') {
      return {
        ok: false,
        code: 'SYSTEM_ENGINE',
        error:
          'Giọng hệ điều hành không xuất được tệp WAV. Hãy chọn VieNeu (native) hoặc chế độ Tự động khi host VieNeu sẵn sàng.',
      };
    }

    // Same pre-processing pipeline as the offscreen handleSpeak(): clean markdown/
    // emoji/URL/e-mail/abbreviations, then dictionary + Vietnamese normalisation.
    // Never log the text here.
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
    let text = prepareSpeechText(cleaned, {
      dictionary: settings.speechDictionary,
      normalizeSpeech: settings.normalizeSpeech !== false,
    });
    if (!text) {
      return { ok: false, code: 'EMPTY_TEXT', error: 'Không có văn bản để xuất WAV.' };
    }
    if (text.length > EXPORT_LIMITS.maxChars) {
      // Cleanup/dictionary/date-time-%/decimal expansion can push a raw text
      // that content.js already capped at 3000 over the cap. Keep the first
      // part at a word boundary (content already toasts "chỉ xuất WAV phần
      // đầu") instead of rejecting the export with TOO_LONG.
      const cut = text.slice(0, EXPORT_LIMITS.maxChars);
      const boundary = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf('\n'));
      const truncated = (boundary > 0 ? cut.slice(0, boundary) : cut).trim();
      if (!truncated) {
        return { ok: false, code: 'EMPTY_TEXT', error: 'Không có văn bản để xuất WAV.' };
      }
      text = truncated;
    }

    const port = ensurePort();
    if (!port) {
      return { ok: false, code: 'NATIVE_UNAVAILABLE', error: EXPORT_PORT_ERROR };
    }

    // The host has ONE synthesis slot. Stop current playback with a notice first;
    // skipNativeStop avoids a late host `stop` racing the export `speak` (the new
    // speak supersedes the old host job).
    const snapshot = await queryPlaybackSnapshot();
    if (snapshot.active || playbackState.active) {
      try {
        await chrome.runtime.sendMessage({
          target: TARGET.OFFSCREEN,
          type: MSG.STOP,
          skipNativeStop: true,
        });
      } catch {
        // The offscreen document may already be gone.
      }
      resetPlaybackState();
      showTabToast(tabId, 'Đã dừng đọc để xuất tệp WAV.', 3500);
    }

    const job = {
      requestId: newRequestId(),
      tabId,
      pcmChunks: [],
      pcmBytes: 0,
      pending: new Map(),
      nextSeq: 0,
      doneSeen: false,
      timer: null,
      finished: false,
    };
    job.timer = setTimeout(() => {
      abortExport(job, 'TIMEOUT', 'Xuất WAV quá thời gian cho phép - đã hủy.', { stopHost: true });
    }, EXPORT_LIMITS.timeoutMs);
    exportJob = job;

    const sent = postHost({
      type: 'speak',
      request_id: job.requestId,
      text,
      voice_id: voiceOrDefault(settings.voiceId),
      speed: clampRate(settings.rate),
      options: speechOptionsFrom(settings),
    });
    if (!sent) {
      if (job.timer) clearTimeout(job.timer);
      job.timer = null;
      job.finished = true;
      if (exportJob === job) exportJob = null;
      return {
        ok: false,
        code: 'NATIVE_UNAVAILABLE',
        error: native.lastError
          ? `Không gửi được yêu cầu tới bộ đọc VieNeu: ${native.lastError}`
          : 'Không gửi được yêu cầu tới bộ đọc VieNeu.',
      };
    }
    // The export speak supersedes any previous host job; clear the stale read id
    // so a later host disconnect cannot report it as a crashed playback.
    native.activeRequest = null;
    return { ok: true, started: true, tabId };
  } finally {
    exportStarting = false;
  }
}

export async function togglePlaybackAction() {
  const snapshot = await queryPlaybackSnapshot();
  if (!snapshot.active) return { ok: true, noop: true };

  const type = snapshot.state === 'paused' ? PLAYBACK_MSG.RESUME : PLAYBACK_MSG.PAUSE;
  try {
    const response = await chrome.runtime.sendMessage({ target: TARGET.OFFSCREEN, type });
    if (response && response.ok !== false && (response.state === 'paused' || response.state === 'playing')) {
      playbackState.active = true;
      playbackState.state = response.state;
      syncContextMenuState();
    }
    return response ?? { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

export async function stopPlaybackAction() {
  // Stop while a WAV export is running cancels the export too (the host slot
  // is shared; the export already stopped offscreen playback).
  if (exportJob) abortExport(exportJob, 'CANCELLED', 'Đã hủy xuất WAV.', { stopHost: true });
  const canCheck = typeof chrome.runtime.getContexts === 'function';
  if (canCheck && !(await hasOffscreenDocument())) {
    resetPlaybackState();
    return { ok: true, noop: true };
  }
  try {
    const response = await chrome.runtime.sendMessage({ target: TARGET.OFFSCREEN, type: MSG.STOP });
    resetPlaybackState();
    return response ?? { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

export async function handleContextMenuClick(info, tab) {
  const id = info?.menuItemId;
  const tabId = tab?.id;

  if (id === MENU_IDS.READ_SELECTION) {
    const selection = typeof info?.selectionText === 'string' ? info.selectionText : '';
    if (!selection.trim()) {
      await showTabToast(tabId, 'Chưa có đoạn văn bản nào được chọn.', 4000);
      return { ok: false, code: 'NO_SELECTION' };
    }
    // The content script runs the shared SPEAK pipeline and shows the floating
    // controls; the selection text is a fallback for when the click collapsed it.
    const delivered = await sendToTab(tabId, {
      target: TARGET.UI,
      type: 'command',
      action: 'read-selection',
      text: selection,
    });
    return { ok: delivered, delivered };
  }

  if (id === MENU_IDS.EXPORT_SELECTION) {
    const selection = typeof info?.selectionText === 'string' ? info.selectionText.trim() : '';
    if (!selection) {
      await showTabToast(tabId, 'Chưa có đoạn văn bản nào được chọn.', 4000);
      return { ok: false, code: 'NO_SELECTION' };
    }
    // The content script runs the export pipeline (same path as the popup
    // button): origin/limits/toasts stay in one place. `all_frames: true` means
    // every iframe runs content.js, so target the exact frame that was clicked
    // (its selectionText) instead of broadcasting and racing every frame.
    const frameId = Number.isInteger(info?.frameId) && info.frameId >= 0 ? info.frameId : 0;
    const delivered = await sendToTab(
      tabId,
      {
        target: TARGET.UI,
        type: 'command',
        action: 'export-selection',
        text: selection,
      },
      { frameId },
    );
    return { ok: delivered, delivered };
  }

  if (id === MENU_IDS.READ_CLIPBOARD) {
    return readClipboardAndSpeak(tabId, tab);
  }

  if (id === MENU_IDS.TOGGLE_PAUSE) {
    return togglePlaybackAction();
  }

  if (id === MENU_IDS.STOP) {
    return stopPlaybackAction();
  }

  return { ok: false, error: 'unknown-menu-item' };
}

export async function handleCommand(command, tab) {
  if (command === COMMANDS.READ_SELECTION) {
    const target = await resolveTab(tab);
    const tabId = target?.id;
    const delivered = await sendToTab(tabId, {
      target: TARGET.UI,
      type: 'command',
      action: 'read-selection',
    });
    return { ok: delivered, delivered };
  }

  if (command === COMMANDS.TOGGLE_PAUSE) {
    return togglePlaybackAction();
  }

  if (command === COMMANDS.STOP) {
    return stopPlaybackAction();
  }

  return { ok: false, error: 'unknown-command' };
}

function onSelectionMessage(message, sender) {
  const tabId = sender?.tab?.id;
  if (typeof tabId === 'number') {
    selectionByTab.set(tabId, message.hasSelection === true);
    focusedTabId = tabId;
  }
  syncContextMenuState();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Message routing
// ---------------------------------------------------------------------------

/**
 * Only extension pages may drive the native port. A content script is not one:
 * it always reports the tab it comes from, and it must never be able to speak
 * for the host or observe host frames.
 */
function isExtensionPage(sender) {
  if (sender?.id !== chrome.runtime.id) return false;
  if (sender.tab) return false; // content scripts always report their tab
  const url = String(sender.url || '');
  return url === '' || url.startsWith(EXTENSION_ROOT);
}

async function handleNativeMessage(message) {
  switch (message.type) {
    case MSG.NATIVE_CONNECT: {
      const port = ensurePort();
      return {
        ok: Boolean(port),
        state: native.state,
        protocol: native.protocol,
        modelLoaded: native.modelLoaded,
        error: port ? undefined : native.lastError || 'native-unavailable',
        ...hostVersionFields(),
      };
    }
    case MSG.NATIVE_SPEAK: {
      // The host has one synthesis slot: a new read cancels any running export
      // (the new `speak` below supersedes the export job on the host).
      if (exportJob) {
        abortExport(exportJob, 'SUPERSEDED', 'Đã hủy xuất WAV vì có lệnh đọc mới.', { stopHost: false });
      }
      if (!message.text || typeof message.text !== 'string') {
        return { ok: false, error: 'Không có văn bản để đọc' };
      }
      if (!ensurePort()) {
        return { ok: false, error: native.lastError || 'Chưa kết nối được bộ đọc VieNeu.' };
      }
      const requestId = message.request_id || newRequestId();
      const sent = postHost({
        type: 'speak',
        request_id: requestId,
        text: message.text,
        voice_id: message.voice_id,
        speed: message.speed,
        // Backward compatible: a caller without options yields the historical
        // defaults; the host validates/clamps again on its side.
        options: speechOptionsFrom(message.options),
      });
      if (!sent) {
        return { ok: false, error: native.lastError || 'Không gửi được yêu cầu tới bộ đọc VieNeu.' };
      }
      native.activeRequest = requestId;
      // An outdated (or version-less) host still reads normally: show the
      // "Host cũ — cần cập nhật" toast once per version on the first read, never
      // for every sentence.
      const version = hostVersionState();
      if (version.outdated && native.protocol !== null && !native.hostVersionNotified) {
        native.hostVersionNotified = true;
        if (typeof message.tabId === 'number') {
          showTabToast(message.tabId, hostVersionNotice(version), 6000).catch(() => {});
        }
      }
      return { ok: true };
    }
    case MSG.NATIVE_STOP: {
      // `stop` cancels whatever the host is synthesising, so it is always safe
      // (and always answered) even when the port is already gone. A stop also
      // cancels a running WAV export: the host slot is shared.
      if (exportJob) {
        abortExport(exportJob, 'CANCELLED', 'Đã hủy xuất WAV.', { stopHost: false });
      }
      postHost({ type: 'stop', request_id: message.request_id || newRequestId() });
      if (message.request_id && message.request_id === native.activeRequest) native.activeRequest = null;
      return { ok: true };
    }
    case MSG.NATIVE_VOICES:
      return requestVoices(5_000);
    case MSG.NATIVE_STATUS:
      return nativeStatusPayload();
    case MSG.NATIVE_WARM: {
      const result = await warmEngine();
      if (result?.skipped) {
        return { ok: true, skipped: result.skipped, warming: false, state: native.state };
      }
      return { ok: result?.ok !== false, warming: Boolean(result?.warming), state: native.state };
    }
    default:
      return { ok: false, error: `unknown native message: ${message.type}` };
  }
}

/**
 * One-shot rewrite of settings left behind by older builds (TEXT2SPEAK-20).
 * The pure helper in lib/settings.js migrates the Piper-era values, clamps
 * out-of-range rate/pause values and drops corrupt dictionary entries; legacy
 * keys stay explicit here so the documented migrations remain auditable.
 */
async function migrateSettings() {
  let stored = {};
  try {
    stored = (await chrome.storage.sync.get(null)) || {};
  } catch {
    return;
  }

  const { patch } = migrateStoredSettings(stored);
  if (stored.engine === 'neural') patch.engine = 'native';
  else if (stored.engine && !ENGINES.includes(stored.engine)) patch.engine = DEFAULTS.engine;
  if (typeof stored.voiceId === 'string' && LEGACY_VOICE_IDS.has(stored.voiceId)) {
    patch.voiceId = DEFAULT_VOICE_ID;
  }
  if ('preload' in stored && typeof stored.preload !== 'boolean') patch.preload = DEFAULTS.preload;

  if (Object.keys(patch).length > 0) await chrome.storage.sync.set(patch);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  // Events are relayed and HELLO warms the host: both are worker-internal. A
  // content script always reports the tab it comes from, and it must never be
  // able to inject playback events or make the worker warm the host.
  if ((message.type === MSG.EVENT || message.type === MSG.HELLO) && sender?.tab) return false;

  if (message.target === TARGET.BACKGROUND && message.type === MSG.EVENT) {
    relayEvent(message.event);
    return false;
  }

  // The offscreen document announces that its listener is registered; answer
  // by making sure it exists (already true) and warming the native host.
  if (message.target === TARGET.BACKGROUND && message.type === MSG.HELLO) {
    warmEngine().catch(() => {});
    return false;
  }

  if (message.target !== TARGET.BACKGROUND) return false;

  // WAV export (TEXT2SPEAK-19): the content script of a tab (ordinary sender)
  // or an extension page may start it; anything else is refused.
  if (message.type === EXPORT_MSG.START) {
    if (!sender?.tab && !isExtensionPage(sender)) {
      sendResponse({ ok: false, error: 'forbidden' });
      return false;
    }
    startExport(message, sender)
      .then((response) => sendResponse(response))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }

  // Audio disk-cache questions from the popup (TEXT2SPEAK-18): routed to
  // requestHostCache(), which asks the native host over its additive cache
  // protocol messages (`cache_stats` / `clear_cache`).
  if (message.type === CACHE_MSG.STATS || message.type === CACHE_MSG.CLEAR) {
    if (!isExtensionPage(sender)) {
      sendResponse({ ok: false, error: 'forbidden' });
      return false;
    }
    const hostType = message.type === CACHE_MSG.CLEAR ? 'clear_cache' : 'cache_stats';
    requestHostCache(hostType)
      .then((response) => sendResponse(response))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }

  // Content scripts report whether their tab has a selection so the context
  // menu can enable/disable "Đọc đoạn đang chọn" (see syncContextMenuState).
  if (message.type === CONTEXT_MSG.SELECTION) {
    sendResponse(onSelectionMessage(message, sender));
    return false;
  }

  // The native transport is answered here; it never reaches the offscreen
  // document (which has no connectNative anyway).
  if (NATIVE_MESSAGES.has(message.type)) {
    if (!isExtensionPage(sender)) {
      console.warn('[tts] refused native message from an untrusted sender', message.type);
      sendResponse({ ok: false, error: 'forbidden' });
      return false;
    }
    handleNativeMessage(message)
      .then((response) => sendResponse(response))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }

  // Settings/host questions are answered from the host client directly.
  if (message.type === MSG.STATUS) {
    handleStatus()
      .then((response) => sendResponse(response))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }

  if (message.type === MSG.VOICES) {
    requestVoices()
      .then((response) => sendResponse(response))
      .catch((error) =>
        sendResponse({ ok: false, voices: [], defaultVoice: DEFAULT_VOICE_ID, error: String(error?.message || error) }),
      );
    return true;
  }

  if (message.type === MSG.WARM) {
    warmEngine()
      .then((response) => sendResponse(response ?? { ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }

  // A user stop (Esc / Dừng đọc) from a content script while a WAV export is
  // running cancels the export too: playback was already stopped for it, so
  // there is no active offscreen read left for this stop to reach.
  if (message.type === MSG.STOP && exportJob) {
    abortExport(exportJob, 'CANCELLED', 'Đã hủy xuất WAV.', { stopHost: true });
  }

  // Everything else is playback: the offscreen document owns it.
  const tabId = sender?.tab?.id ?? message.tabId ?? null;
  forwardToEngine(message, tabId)
    .then((response) => sendResponse(response))
    .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
  return true;
});

// ---------------------------------------------------------------------------
// Keep-alive port + host liveness probe
// ---------------------------------------------------------------------------

const keepalivePorts = new Set();
let hostProbeTimer = null;

function stopHostProbe() {
  if (hostProbeTimer) {
    clearInterval(hostProbeTimer);
    hostProbeTimer = null;
  }
}

function startHostProbe() {
  if (hostProbeTimer) return;
  hostProbeTimer = setInterval(() => {
    const port = native.port;
    if (!port) return; // never spawn the host from the timer
    // The probe is a liveness check, so it carries the same deadline as the
    // connect ping: a host that stopped answering gets its port dropped (and is
    // then replaced by onHostDisconnect's backoff) instead of looking warm.
    armPingWatchdog(port);
    postHost({ type: 'status', request_id: newRequestId() });
  }, HOST_PROBE_MS);
}

/**
 * The worker may have been restarted while the offscreen document survived: its
 * keep-alive port reconnects, so restore the warm host the preload setting asks
 * for (the port itself was lost with the old worker).
 */
async function restoreHostAfterRestart() {
  if (native.port || native.reconnectTimer || native.unavailable) return;
  const settings = { ...DEFAULTS, ...(await readSettings()) };
  if (!settings.preload || engineOrDefault(settings.engine) === 'system') return;
  if (!ensurePort()) return;
  postHost({ type: 'list_voices', request_id: newRequestId() });
  postHost({ type: 'warm', request_id: newRequestId() });
}

/**
 * The audio document is gone. Chrome closes an idle offscreen document after
 * ~30 s (a 0.00001-gain WebAudio loop does not prevent that), which is fine: the
 * native messaging port is what keeps this worker - and the host - alive
 * (Chrome 105+: a connected `connectNative` port keeps the worker alive), so the
 * loaded model survives the document. Only the explicit "give the RAM back"
 * cases (preload off, engine system, no host) tear the port down.
 */
async function onAudioDocumentGone() {
  let settings = { ...DEFAULTS };
  try {
    settings = { ...DEFAULTS, ...(await readSettings()) };
  } catch (error) {
    // A storage hiccup must not silently drop a warm model: keep the default
    // (preload on) and let the explicit preload:false path free the RAM.
    console.warn('[tts] could not read settings after the audio document closed', error);
  }

  // A new document may have connected while the settings read was in flight
  // (the user clicked Read again right after the old document closed): that
  // document is the player now, so `activeRequest` is not dying.
  if (keepalivePorts.size > 0) return;

  // A document that closes mid-read took the player with it. Fail that request on
  // the crashed-host path (stop the host job, relay the failure) instead of
  // leaving `activeRequest` pointing at a read nobody can consume.
  const dying = native.activeRequest;
  if (dying) {
    native.activeRequest = null;
    postHost({ type: 'stop', request_id: dying });
    relayHostFrame({
      ok: false,
      request_id: dying,
      error: { code: 'HOST_CRASHED', message: 'Cửa sổ phát âm thanh đã đóng.' },
    });
    relayEvent({ type: 'engine', engine: 'system', reason: 'host-crash' });
  }

  // A WAV export only needs the service worker + native port: keep the host
  // (and its loaded model) alive even when preload is off and the audio
  // document was closed.
  if (exportJob) {
    audioKeepAliveRequested = false;
    startHostProbe();
    return;
  }

  const keepWarm =
    settings.preload !== false && engineOrDefault(settings.engine) !== 'system' && !native.unavailable;
  if (keepWarm) {
    // The port, the host and its model stay. The next read creates a fresh
    // document, which finds the port already warm (see restoreHostAfterRestart).
    audioKeepAliveRequested = false;
    startHostProbe();
    return;
  }

  // preload off / engine system / no host: really return the ~600-900 MB.
  stopHostProbe();
  disconnectHost();
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== KEEPALIVE_PORT) return;

  keepalivePorts.add(port);
  startHostProbe();
  restoreHostAfterRestart();

  // The audio document is alive: this port is how the worker learns that (and
  // when it goes away). It does NOT keep the worker alive by itself.
  port.onMessage.addListener(() => {});
  port.onDisconnect.addListener(() => {
    // Reading `lastError` keeps DevTools from logging an "unchecked" warning.
    void chrome.runtime.lastError;
    keepalivePorts.delete(port);
    if (keepalivePorts.size > 0) return;
    onAudioDocumentGone();
  });
});

// Pre-warm when the preferred voice or engine changes: the model is loaded once
// per host process, so a change only needs the host awake.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;

  if (changes.preload && changes.preload.newValue === false) {
    // Turning preload off should actually free the ~600-900 MB the host holds.
    // The offscreen document is closed after a stop and the host port is
    // disconnected; the next click reloads the model cold.
    forwardToEngine({ type: MSG.STOP }, null)
      .catch(() => {})
      .then(() => new Promise((resolve) => setTimeout(resolve, 250)))
      .then(() => closeOffscreen())
      .then(() => {
        stopHostProbe();
        disconnectHost();
      });
    return;
  }

  // Live playback settings (rate, native/system voice): relay to the offscreen
  // document so an active read applies them according to its engine policy.
  if (changes.rate || changes.voiceId || changes.systemVoiceName) {
    hasOffscreenDocument()
      .then((exists) => (exists ? forwardToEngine({ type: PLAYBACK_MSG.UPDATE }, null) : null))
      .catch(() => {});
  }

  if (!changes.voiceId && !changes.engine && !changes.preload) return;
  warmEngine().catch(() => {});
});

async function boot() {
  setupContextMenus();
  await migrateSettings();
  const settings = { ...DEFAULTS, ...(await readSettings()) };
  // "Bấm là đọc ngay": load the model with the browser, not with the click.
  if (settings.preload && settings.engine !== 'system') warmEngine().catch(() => {});
}

chrome.runtime.onInstalled.addListener(boot);
chrome.runtime.onStartup.addListener(boot);

// Right-click items and global shortcuts (Alt+Shift+R/P/S by default; rebindable
// in chrome://extensions/shortcuts).
chrome.contextMenus.onClicked.addListener((info, tab) => {
  handleContextMenuClick(info, tab).catch((error) => {
    console.warn('[tts] context menu action failed', error);
  });
});

chrome.commands.onCommand.addListener((command, tab) => {
  handleCommand(command, tab).catch((error) => {
    console.warn('[tts] shortcut action failed', command, error);
  });
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  if (typeof activeInfo?.tabId === 'number') focusedTabId = activeInfo.tabId;
  syncContextMenuState();
});

// Do not keep reading for a tab that no longer exists.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  selectionByTab.delete(tabId);
  if (focusedTabId === tabId) focusedTabId = null;
  syncContextMenuState();
  try {
    if (!(await hasOffscreenDocument())) return;
    await chrome.runtime.sendMessage({ target: TARGET.OFFSCREEN, type: MSG.STOP, tabId });
  } catch {
    // engine already gone
  }
});
