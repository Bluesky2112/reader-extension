(() => {
  // Read Aloud Lite - in-page UI only.
  //
  // All speech happens in the extension's offscreen document, so this script
  // never blocks the host page: no synthesis, no model loading, no full-page
  // MutationObserver. It only shows two small buttons and forwards messages.

  const READ_BTN_ID = 'fb-reader-btn';
  const STOP_BTN_ID = 'fb-reader-stop';
  const TOAST_ID = 'fb-reader-toast';
  const MAX_TEXT_LENGTH = 50_000;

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

  chrome.storage.sync
    .get({ isEnabled: true, engine: 'auto' })
    .then((value) => {
      enabled = value.isEnabled !== false;
      engine = value.engine || 'auto';
    })
    .catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    if (changes.isEnabled) enabled = changes.isEnabled.newValue !== false;
    if (changes.engine) engine = changes.engine.newValue || 'auto';
  });

  // Chrome closes the offscreen audio host ~30 s after audio stops, which drops
  // the 63 MB model from RAM (it stays in OPFS). Warming while the user is still
  // selecting text means the Read click usually finds the engine ready, instead
  // of paying the ~1.5 s reload. Throttled so drag-selecting cannot spam IPC.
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
  let lastSelectionTruncated = false;
  const selectedText = () => {
    const selection = window.getSelection?.();
    const raw = String(selection ?? '').replace(/\s+/g, ' ').trim();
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
  // It must stay above the 30 s download-headers timeout: the first body bytes
  // of a 63 MB download may legitimately take that long.
  const SPEAK_WATCHDOG_MS = 35000;
  let watchdogTimer = 0;

  // A dead engine (worker crash, stalled model load) would otherwise leave the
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
      showToast('Không nhận được phản hồi từ engine đọc; thử lại.', 6000);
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

  document.addEventListener(
    'mouseup',
    (event) => {
      if (isOwnElement(event.target)) return;

      const text = selectedText();
      if (!text) {
        dismissReadButton();
        return;
      }

      if (!enabled) return;

      warmNeural();
      showReadButton(event.clientX, event.clientY, text);
    },
    true,
  );

  // Keyboard selections (Shift+arrows, Ctrl+A) never fire `mouseup`.
  document.addEventListener(
    'keyup',
    (event) => {
      if (isOwnElement(event.target)) return;
      // Cheap O(1) guard against running the whitespace normaliser on every key.
      if (window.getSelection?.()?.isCollapsed !== false) return;
      if (!selectedText()) return;
      warmNeural();
    },
    true,
  );

  document.addEventListener(
    'mousedown',
    (event) => {
      if (!isOwnElement(event.target)) dismissReadButton();
    },
    true,
  );

  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape') return;
      dismissReadButton();
      if (speaking) stopReading();
    },
    true,
  );

  window.addEventListener('scroll', dismissReadButton, { passive: true });

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.target !== 'ui') return;

    // Any engine event proves the pipeline is alive: restart the watchdog.
    if (
      message.type === 'alive' ||
      message.type === 'engine' ||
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
        if (message.engine === 'system' && message.reason === 'not-downloaded') {
          showToast('Giọng neural chưa tải. Mở biểu tượng extension để tải một lần (63 MB).', 7000);
        } else if (message.engine === 'system' && message.reason === 'audio-blocked') {
          showToast('Chrome chưa cho phát âm thanh neural; lần này đọc bằng giọng hệ điều hành.', 6000);
        }
        break;
      case 'status':
        if (!speaking) break;
        if (message.phase === 'download' && message.progress) {
          const total = message.progress.total || 0;
          const loaded = message.progress.loaded || 0;
          const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null;
          showToast(percent === null ? 'Đang tải giọng neural…' : `Đang tải giọng neural… ${percent}%`, 1500);
        } else if (
          message.phase === 'starting' ||
          message.phase === 'session' ||
          message.phase === 'warmup'
        ) {
          showToast('Đang khởi động giọng neural…', 1500);
        }
        break;
      default:
        break;
    }
  });
})();
