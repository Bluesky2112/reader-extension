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
  DEFAULTS,
  DEFAULT_VOICE_ID,
  ENGINES,
  MSG,
  PLAYBACK_MSG,
  TARGET,
  engineOrDefault,
} from './lib/constants.js';
import {
  HOST_NAME,
  PING_TIMEOUT_MS,
  PROTOCOL,
  RECONNECT_DELAYS_MS,
  isNativeUnavailableError,
  normaliseVoices,
} from './lib/native.js';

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

const readSettings = () => chrome.storage.sync.get(DEFAULTS);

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

function settleVoiceWaiters(payload) {
  while (voiceWaiters.length) {
    const resolve = voiceWaiters.shift();
    resolve(payload);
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

/** The browser has no usable host: give up for this session (no retries). */
function markUnavailable(reason) {
  native.unavailable = true;
  native.state = 'unavailable';
  native.lastError = reason || 'native-unavailable';
  native.modelLoaded = false;
  native.protocol = null;
  native.intentionalShutdown = false;
  clearReconnect();
  clearPingWatchdog();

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
  native.port = null;
  native.modelLoaded = false;
  native.protocol = null;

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

  if (message.type === 'pong') {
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
    relayEvent({ type: 'host', state: native.state, protocol: native.protocol });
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
    native.modelLoaded = message.model_loaded;
    if (native.modelLoaded) native.state = 'ready';
    else if (message.model_loading) native.state = 'warming';
    relayEvent({ type: 'host', state: native.state, modelLoaded: native.modelLoaded });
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
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Đọc văn bản thành tiếng bằng âm thanh của extension.',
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

function relayEvent(event) {
  if (!event || typeof event !== 'object') return;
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
  native.voiceCache = null;
  native.state = 'idle';
  native.lastError = null;
  native.activeRequest = null;
  settleVoiceWaiters({ ok: false, voices: [], defaultVoice: DEFAULT_VOICE_ID, error: 'host-disconnected' });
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
        }
      : null,
    native: {
      available: payload.available,
      state: payload.state,
      modelLoaded: payload.modelLoaded,
      defaultVoice: payload.defaultVoice,
      voices: payload.voices,
      lastError: payload.lastError,
    },
    active,
  };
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
      };
    }
    case MSG.NATIVE_SPEAK: {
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
      });
      if (!sent) {
        return { ok: false, error: native.lastError || 'Không gửi được yêu cầu tới bộ đọc VieNeu.' };
      }
      native.activeRequest = requestId;
      return { ok: true };
    }
    case MSG.NATIVE_STOP: {
      // `stop` cancels whatever the host is synthesising, so it is always safe
      // (and always answered) even when the port is already gone.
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

/** One-shot rewrite of settings left behind by the Piper build. */
async function migrateSettings() {
  let stored = {};
  try {
    stored = (await chrome.storage.sync.get(null)) || {};
  } catch {
    return;
  }

  const patch = {};
  if (stored.engine === 'neural') patch.engine = 'native';
  else if (stored.engine && !ENGINES.includes(stored.engine)) patch.engine = DEFAULTS.engine;
  if (typeof stored.voiceId === 'string' && LEGACY_VOICE_IDS.has(stored.voiceId)) {
    patch.voiceId = DEFAULT_VOICE_ID;
  }
  if (typeof stored.preload !== 'boolean') patch.preload = DEFAULTS.preload;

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
  await migrateSettings();
  const settings = { ...DEFAULTS, ...(await readSettings()) };
  // "Bấm là đọc ngay": load the model with the browser, not with the click.
  if (settings.preload && settings.engine !== 'system') warmEngine().catch(() => {});
}

chrome.runtime.onInstalled.addListener(boot);
chrome.runtime.onStartup.addListener(boot);

// Do not keep reading for a tab that no longer exists.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  try {
    if (!(await hasOffscreenDocument())) return;
    await chrome.runtime.sendMessage({ target: TARGET.OFFSCREEN, type: MSG.STOP, tabId });
  } catch {
    // engine already gone
  }
});
