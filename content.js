(() => {
  // Read Aloud Lite - in-page UI only.
  //
  // All speech happens in the extension (native host -> offscreen document), so
  // this script never blocks the host page: no synthesis, no model loading, no
  // full-page MutationObserver. It only shows two small buttons and forwards
  // messages.

  const READ_BTN_ID = 'fb-reader-btn';
  const STOP_BTN_ID = 'fb-reader-stop';
  const TOAST_ID = 'fb-reader-toast';
  // Keep in sync with MAX_TEXT_LENGTH in lib/constants.js (the exported source of
  // truth): content scripts are not ES modules, so the literal is repeated here.
  // It must match the native host's MAX_TEXT (host/tts_engine.py, 20 000): a
  // longer request is answered `TOO_LONG` (fatal), so the extra text is cut here
  // and the user is told, instead of the read failing.
  const MAX_TEXT_LENGTH = 20_000;
  const CONTENT_VERSION = '3.1.0';

  // On an extension reload Chrome does not re-run content scripts in existing
  // tabs, but a repeated manual injection can happen. Removing the previous
  // instance first keeps exactly one button and one set of listeners per frame.
  try {
    globalThis.__readAloudLite?.teardown?.();
  } catch {
    // ignore a foreign/old instance
  }

  let readButton = null;
  let stopButton = null;
  let toastElement = null;
  let toastTimer = 0;
  let repinTimer = 0;
  let speaking = false;
  // Settings are cached at load and kept in sync, so the `mouseup` hot path needs
  // no storage round trip.
  let enabled = true;
  let engine = 'auto';

  const WARM_THROTTLE_MS = 3000;
  let lastWarmAt = 0;

  const listeners = [];
  function listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    listeners.push([target, type, handler, options]);
  }

  chrome.storage.sync
    .get({ isEnabled: true, engine: 'auto' })
    .then((value) => {
      enabled = value.isEnabled !== false;
      engine = value.engine || 'auto';
    })
    .catch(() => {});
  const onStorageChanged = (changes, area) => {
    if (area !== 'sync') return;
    if (changes.isEnabled) enabled = changes.isEnabled.newValue !== false;
    if (changes.engine) engine = changes.engine.newValue || 'auto';
  };
  chrome.storage.onChanged.addListener(onStorageChanged);
  listeners.push([chrome.storage.onChanged, 'onChanged', onStorageChanged]);

  // The audio document can be closed by Chrome; the host and its ~600–900 MB
  // stay warm while preload is on because the service worker holds the native
  // port. Warming while the user is still selecting text means the Read click
  // usually finds the host (and its loaded model) already warm, instead of
  // paying the cold start.
  //
  // Literal type instead of MSG.WARM: content scripts are not ES modules and
  // cannot import lib/constants.js ('tts/warm' is the value defined there).
  function warmNeural() {
    if (!enabled || engine === 'system') return;
    const now = Date.now();
    if (now - lastWarmAt < WARM_THROTTLE_MS) return;
    lastWarmAt = now;
    chrome.runtime.sendMessage({ target: 'background', type: 'tts/warm' }).catch(() => {});
  }

  const isOwnElement = (element) =>
    element instanceof Element && [READ_BTN_ID, STOP_BTN_ID, TOAST_ID].includes(element.id);

  // Cut on a word boundary so the last spoken word is still a word. Only the
  // truncation *fact* is recorded here: a `keyup` selection check must not toast,
  // so startReading() shows the message once a read actually starts.
  //
  // Punctuation AND line breaks survive normalization: the host turns a comma
  // into a ~150 ms pause, `.?!…` into ~420 ms and a newline into ~600 ms, so
  // collapsing newlines here would flatten real paragraph pauses.
  let lastSelectionTruncated = false;
  const selectedText = () => {
    const selection = window.getSelection?.();
    const raw = String(selection ?? '')
      .replace(/\u00a0/g, ' ')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/ ?\n[ \t]*(?:\n[ \t]*)+/g, '\n')
      .replace(/^[\s]+|[\s]+$/g, '');
    lastSelectionTruncated = raw.length > MAX_TEXT_LENGTH;
    if (!lastSelectionTruncated) return raw;

    const cut = raw.slice(0, MAX_TEXT_LENGTH);
    const lastSpace = cut.lastIndexOf(' ');
    return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim();
  };

  // ---------------------------------------------------------------------------
  // Floating buttons
  // ---------------------------------------------------------------------------

  function removeButton(button) {
    if (button?.parentNode) button.remove();
    return null;
  }

  function dismissReadButton() {
    readButton = removeButton(readButton);
  }

  function dismissToast() {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = 0;
    }
    if (toastElement?.parentNode) toastElement.remove();
    toastElement = null;
  }

  function showToast(text, duration = 4000) {
    if (!text) return;
    // Reuse the node: status events can arrive a few times per second and
    // replacing the element each time re-parses the inline style every time.
    if (!toastElement?.parentNode) {
      toastElement = document.createElement('div');
      toastElement.id = TOAST_ID;
      toastElement.style.cssText = `
      position: fixed !important; left: 50% !important; top: 16px !important;
      transform: translateX(-50%) !important; z-index: 2147483647 !important;
      padding: 8px 14px !important; background: #202124 !important; color: #fff !important;
      border-radius: 6px !important; font: 13px/1.4 system-ui, sans-serif !important;
      box-shadow: 0 4px 14px rgba(0,0,0,0.35) !important; max-width: 70vw !important;
      pointer-events: none !important;
    `;
      document.documentElement.appendChild(toastElement);
    }
    if (toastElement.textContent !== text) toastElement.textContent = text;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(dismissToast, duration);
  }

  function showReadButton(x, y, text) {
    dismissReadButton();

    const button = document.createElement('button');
    button.id = READ_BTN_ID;
    button.textContent = '🔊 Đọc';
    button.style.cssText = `
      position: fixed !important; z-index: 2147483647 !important; display: block !important;
      padding: 4px 12px !important; background: #1a73e8 !important; color: #fff !important;
      border: none !important; border-radius: 4px !important; cursor: pointer !important;
      font: bold 13px/1.3 system-ui, sans-serif !important;
      box-shadow: 0 2px 6px rgba(0,0,0,0.3) !important;
    `;

    const left = Math.max(4, Math.min(window.innerWidth - 90, x));
    const top = Math.min(window.innerHeight - 40, Math.max(4, y + 14));
    button.style.left = `${left}px`;
    button.style.top = `${top}px`;

    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      dismissReadButton();
      startReading(text);
    });

    document.documentElement.appendChild(button);
    readButton = button;
  }

  function showStopButton() {
    if (!stopButton) {
      stopButton = document.createElement('button');
      stopButton.id = STOP_BTN_ID;
      stopButton.textContent = '⏹ Dừng đọc';
      stopButton.style.cssText = `
        position: fixed !important; bottom: 20px !important; right: 20px !important;
        z-index: 2147483647 !important; display: block !important;
        padding: 8px 14px !important; background: #d93025 !important; color: #fff !important;
        border: none !important; border-radius: 6px !important; cursor: pointer !important;
        font: bold 14px/1.3 system-ui, sans-serif !important;
        box-shadow: 0 4px 12px rgba(0,0,0,0.3) !important;
      `;
      stopButton.addEventListener('click', (event) => {
        event.stopPropagation();
        stopReading();
      });
    }
    if (!stopButton.parentNode) document.documentElement.appendChild(stopButton);
  }

  function hideStopButton() {
    stopButton = removeButton(stopButton);
  }

  // SPA pages may wipe injected nodes. A light interval - only while speaking -
  // re-attaches the stop button instead of observing the whole document.
  function startRepinLoop() {
    stopRepinLoop();
    repinTimer = setInterval(() => {
      if (!speaking) return;
      if (!document.getElementById(STOP_BTN_ID)) showStopButton();
    }, 1500);
  }

  function stopRepinLoop() {
    if (repinTimer) {
      clearInterval(repinTimer);
      repinTimer = 0;
    }
  }

  // ---------------------------------------------------------------------------
  // Speech control
  // ---------------------------------------------------------------------------

  // Keep in sync with SPEAK_WATCHDOG_MS in lib/constants.js: content scripts are
  // not modules, so the value is repeated here (a test asserts the equality).
  // It is deliberately below the native host's 120 s first-frame deadline
  // (SENTENCE_TIMEOUT_S / LOAD_GUARD_S): the first click may wait for the 581 MB
  // model load, and the offscreen document sends an `alive` pulse every 5 s so a
  // healthy load keeps re-arming this.
  const SPEAK_WATCHDOG_MS = 35000;
  let watchdogTimer = 0;

  // A dead engine (host crash, stalled model load) would otherwise leave the
  // stop button up forever with no audio.
  function armWatchdog() {
    clearWatchdog();
    if (!speaking) return;
    watchdogTimer = setTimeout(() => {
      watchdogTimer = 0;
      if (!speaking) return;
      // Hiding the UI is not enough: a Speak still parked on the engine is not
      // stale yet and would start audio after the watchdog window with no stop
      // button and no Esc. stopReading() sends tts/stop, which bumps the offscreen
      // request generation, so that parked Speak becomes stale and cannot play.
      stopReading();
      showToast('Không nhận được phản hồi từ bộ đọc; đã dừng. Thử lại.', 6000);
    }, SPEAK_WATCHDOG_MS);
  }

  function clearWatchdog() {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = 0;
    }
  }

  function startReading(text) {
    // selectedText() already cut the text; tell the user now that a read starts.
    if (lastSelectionTruncated) {
      showToast(`Đoạn chọn dài hơn ${MAX_TEXT_LENGTH.toLocaleString('vi-VN')} ký tự - chỉ đọc phần đầu.`, 5000);
    }
    speaking = true;
    showStopButton();
    startRepinLoop();
    armWatchdog();

    chrome.runtime
      .sendMessage({ target: 'background', type: 'tts/speak', text })
      .then((response) => {
        if (!response) return;
        if (response.ok === false) {
          finishSpeaking();
          showToast(response.error || 'Không đọc được văn bản này.', 5000);
        }
      })
      .catch((error) => {
        finishSpeaking();
        showToast(`Không kết nối được extension: ${error?.message || error}`, 5000);
      });
  }

  function stopReading() {
    speaking = false;
    clearWatchdog();
    hideStopButton();
    stopRepinLoop();
    chrome.runtime.sendMessage({ target: 'background', type: 'tts/stop' }).catch(() => {});
  }

  function finishSpeaking() {
    speaking = false;
    clearWatchdog();
    hideStopButton();
    stopRepinLoop();
    dismissToast();
  }

  // ---------------------------------------------------------------------------
  // Event wiring
  // ---------------------------------------------------------------------------

  function onMouseUp(event) {
    if (isOwnElement(event.target)) return;

    const text = selectedText();
    if (!text) {
      dismissReadButton();
      return;
    }

    if (!enabled) return;

    warmNeural();
    showReadButton(event.clientX, event.clientY, text);
  }

  // Keyboard selections (Shift+arrows, Ctrl+A) never fire `mouseup`.
  function onKeyUp(event) {
    if (isOwnElement(event.target)) return;
    // Cheap O(1) guard against running the whitespace normaliser on every key.
    if (window.getSelection?.()?.isCollapsed !== false) return;
    if (!selectedText()) return;
    warmNeural();
  }

  function onMouseDown(event) {
    if (!isOwnElement(event.target)) dismissReadButton();
  }

  function onKeyDown(event) {
    if (event.key !== 'Escape') return;
    dismissReadButton();
    if (speaking) stopReading();
  }

  const onScroll = () => dismissReadButton();

  listen(document, 'mouseup', onMouseUp, true);
  listen(document, 'keyup', onKeyUp, true);
  listen(document, 'mousedown', onMouseDown, true);
  listen(document, 'keydown', onKeyDown, true);
  listen(window, 'scroll', onScroll, { passive: true });

  const onRuntimeMessage = (message) => {
    if (!message || message.target !== 'ui') return;

    // Any engine event proves the pipeline is alive: restart the watchdog.
    if (
      message.type === 'alive' ||
      message.type === 'engine' ||
      message.type === 'host' ||
      message.type === 'status' ||
      message.type === 'ready' ||
      message.type === 'ended' ||
      message.type === 'error' ||
      message.type === 'warning' ||
      message.type === 'stopped'
    ) {
      if (speaking) armWatchdog();
    }

    switch (message.type) {
      case 'ended':
      case 'stopped':
        finishSpeaking();
        break;
      case 'error':
        finishSpeaking();
        showToast(message.message || 'Lỗi khi đọc.', 6000);
        break;
      case 'warning':
        // A single chunk failed; reading continues.
        showToast(message.message || 'Một đoạn không đọc được, đã bỏ qua.', 5000);
        break;
      case 'engine':
        if (message.engine === 'native') break;
        if (message.engine === 'system' && message.reason === 'native-unavailable') {
          showToast(
            'Chưa cài hoặc không kết nối được native host VieNeu. Đang đọc bằng giọng hệ điều hành.',
            7000,
          );
        } else if (message.engine === 'system' && message.reason === 'host-crash') {
          showToast('Bộ đọc VieNeu vừa ngắt kết nối; đang đọc bằng giọng hệ điều hành.', 6000);
        } else if (message.engine === 'system' && message.reason === 'audio-blocked') {
          showToast('Trình duyệt chưa cho phát âm thanh neural; lần này đọc bằng giọng hệ điều hành.', 6000);
        } else if (message.engine === 'system' && message.message) {
          showToast(`Bộ đọc VieNeu lỗi (${message.reason}); dùng giọng hệ điều hành.`, 6000);
        }
        break;
      case 'host':
        // Host lifecycle from the offscreen document. Only a model load that the
        // current read is waiting on deserves a toast; `ready` is silent.
        if (!speaking) break;
        if (message.state === 'warming') showToast('Đang nạp model VieNeu…', 2000);
        break;
      default:
        break;
    }
  };

  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  listeners.push([chrome.runtime.onMessage, 'onMessage', onRuntimeMessage]);

  function teardown() {
    for (const [target, type, handler, options] of listeners.splice(0)) {
      try {
        if (type === 'onChanged') target.removeListener(handler);
        else if (type === 'onMessage') target.removeListener(handler);
        else target.removeEventListener(type, handler, options);
      } catch {
        // ignore
      }
    }
    clearWatchdog();
    stopRepinLoop();
    dismissToast();
    dismissReadButton();
    hideStopButton();
    speaking = false;
    if (globalThis.__readAloudLite?.teardown === teardown) globalThis.__readAloudLite = null;
  }

  globalThis.__readAloudLite = { version: CONTENT_VERSION, teardown };
})();
