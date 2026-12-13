// Service worker: lifecycle + message router.
//
// The engine lives in the offscreen document, so this worker only has to make
// sure that document exists and forward messages between the content script,
// the popup and the engine.

import { DEFAULTS, MSG, TARGET } from './lib/constants.js';

const OFFSCREEN_PATH = 'offscreen.html';
const OFFSCREEN_URL = chrome.runtime.getURL(OFFSCREEN_PATH);

// The offscreen document's `chrome` object exposes only `runtime` in MV3, so it
// cannot read `chrome.storage` itself. The service worker is the settings owner
// and attaches a snapshot to every message that needs one.
const NEEDS_SETTINGS = new Set([MSG.SPEAK, MSG.WARM, MSG.MODEL_DOWNLOAD, MSG.MODEL_REMOVE]);

const readSettings = () => chrome.storage.sync.get(DEFAULTS);

let creating = null;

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

function warmEngine() {
  return forwardToEngine({ type: MSG.WARM }, null).catch(() => {});
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.target === TARGET.BACKGROUND && message.type === MSG.EVENT) {
    relayEvent(message.event);
    return false;
  }

  // The offscreen document announces that its listener is registered; answer
  // with a WARM carrying the current settings (see boot() for the fast path).
  if (message.target === TARGET.BACKGROUND && message.type === MSG.HELLO) {
    warmEngine();
    return false;
  }

  if (message.target === TARGET.BACKGROUND) {
    const tabId = sender?.tab?.id ?? message.tabId ?? null;
    forwardToEngine(message, tabId)
      .then((response) => sendResponse(response))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }

  return false;
});

// Pre-warm when the preferred voice or engine changes. `forwardToEngine` makes
// sure the offscreen document exists and passes the fresh settings along.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  if (!changes.voiceId && !changes.engine) return;
  warmEngine();
});

function boot() {
  warmEngine();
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
