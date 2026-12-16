(() => {
  // Read Aloud Lite - in-page UI only.
  //
  // All speech happens in the extension (native host -> offscreen document), so
  // this script never blocks the host page: no synthesis, no model loading, no
  // full-page MutationObserver. It only shows two small buttons and forwards
  // messages.

  const READ_BTN_ID = 'fb-reader-btn';
  const CONTROLS_ID = 'fb-reader-controls';
  const PAUSE_BTN_ID = 'fb-reader-pause';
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
  let controlsBar = null;
  let pauseButton = null;
  let stopButton = null;
  let toastElement = null;
  let toastTimer = 0;
  let repinTimer = 0;
  let speaking = false;
  // 'idle' | 'playing' | 'paused' - mirrors the offscreen playback state.
  let playbackState = 'idle';
  // Settings are cached at load and kept in sync, so the `mouseup` hot path needs
  // no storage round trip.
  let enabled = true;
  let engine = 'auto';

  const WARM_THROTTLE_MS = 3000;
  let lastWarmAt = 0;

  // Context-menu enablement: report selection presence to the background.
  // Literal message type 'tts/selection' matches CONTEXT_MSG.SELECTION in
  // lib/constants.js (content scripts cannot import ES modules).
  let lastReportedSelection = null;
  let selectionReportTimer = 0;
  const SELECTION_REPORT_MS = 150;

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
    element instanceof Element &&
    [READ_BTN_ID, CONTROLS_ID, PAUSE_BTN_ID, STOP_BTN_ID, TOAST_ID].includes(element.id);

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

  // Normalise text that did not come from window.getSelection(): clipboard
  // text, or a context-menu selection snapshot sent by the background. Same
  // punctuation/newline rules and the same 20 000-character cut as selectedText.
  const normaliseRawText = (text) => {
    const raw = String(text ?? '')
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

  function selectionPresence() {
    const selection = window.getSelection?.();
    if (!selection || selection.isCollapsed) return false;
    return String(selection).trim().length > 0;
  }

  function reportSelectionState() {
    const hasSelection = selectionPresence();
    if (hasSelection === lastReportedSelection) return;
    lastReportedSelection = hasSelection;
    chrome.runtime
      .sendMessage({ target: 'background', type: 'tts/selection', hasSelection })
      .catch(() => {});
  }

  function scheduleSelectionReport() {
    if (selectionReportTimer) return;
    selectionReportTimer = setTimeout(() => {
      selectionReportTimer = 0;
      reportSelectionState();
    }, SELECTION_REPORT_MS);
  }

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

  function makeControlButton(id, label, background, onClick) {
    const button = document.createElement('button');
    button.id = id;
    button.textContent = label;
    button.style.cssText = `
      position: static !important; display: block !important;
      padding: 8px 14px !important; background: ${background} !important; color: #fff !important;
      border: none !important; border-radius: 6px !important; cursor: pointer !important;
      font: bold 14px/1.3 system-ui, sans-serif !important;
      box-shadow: 0 4px 12px rgba(0,0,0,0.3) !important;
    `;
    // Keep the page selection alive when the user clicks the floating bar.
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      event.preventDefault();
      onClick();
    });
    return button;
  }

  function showControls() {
    if (!controlsBar) {
      controlsBar = document.createElement('div');
      controlsBar.id = CONTROLS_ID;
      controlsBar.style.cssText = `
        position: fixed !important; bottom: 20px !important; right: 20px !important;
        z-index: 2147483647 !important; display: flex !important; gap: 8px !important;
        align-items: center !important;
      `;
      controlsBar.addEventListener('mousedown', (event) => event.preventDefault());
      controlsBar.addEventListener('click', (event) => event.stopPropagation());
      pauseButton = makeControlButton(PAUSE_BTN_ID, '⏸ Tạm dừng', '#1a73e8', togglePause);
      stopButton = makeControlButton(STOP_BTN_ID, '⏹ Dừng', '#d93025', stopReading);
      controlsBar.appendChild(pauseButton);
      controlsBar.appendChild(stopButton);
    }
    if (pauseButton) pauseButton.textContent = playbackState === 'paused' ? '▶ Tiếp tục' : '⏸ Tạm dừng';
    if (!controlsBar.parentNode) document.documentElement.appendChild(controlsBar);
  }

  function hideControls() {
    if (controlsBar?.parentNode) controlsBar.remove();
    controlsBar = null;
    pauseButton = null;
    stopButton = null;
  }

  // SPA pages may wipe injected nodes. A light interval - only while speaking -
  // re-attaches the floating controls instead of observing the whole document.
  function startRepinLoop() {
    stopRepinLoop();
    repinTimer = setInterval(() => {
      if (!speaking) return;
      if (!document.getElementById(CONTROLS_ID) || !document.getElementById(STOP_BTN_ID)) {
        hideControls();
        showControls();
      }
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
  // stop button up forever with no audio. Paused reads are not watched: the
  // user deliberately stopped the clock.
  function armWatchdog() {
    clearWatchdog();
    if (!speaking || playbackState === 'paused') return;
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

  function applyPlaybackState(next) {
    playbackState = next === 'paused' ? 'paused' : next === 'playing' ? 'playing' : 'idle';
    if (pauseButton) pauseButton.textContent = playbackState === 'paused' ? '▶ Tiếp tục' : '⏸ Tạm dừng';
    if (!speaking) return;
    if (playbackState === 'paused') clearWatchdog();
    else if (playbackState === 'playing') armWatchdog();
  }

  function togglePause() {
    if (!speaking) return;
    // Literal message types: content scripts are not ES modules and cannot
    // import lib/constants.js ('tts/pause' / 'tts/resume' there).
    const type = playbackState === 'paused' ? 'tts/resume' : 'tts/pause';
    chrome.runtime
      .sendMessage({ target: 'background', type })
      .then((response) => {
        if (!speaking) return;
        if (response?.ok === false) {
          showToast(response.error || 'Không đổi được trạng thái phát.', 4000);
          return;
        }
        if (response?.state === 'paused' || response?.state === 'playing') {
          applyPlaybackState(response.state);
        }
      })
      .catch((error) => {
        showToast(`Không đổi được trạng thái phát: ${error?.message || error}`, 4000);
      });
  }

  function startReading(text) {
    // selectedText() already cut the text; tell the user now that a read starts.
    if (lastSelectionTruncated) {
      showToast(`Đoạn chọn dài hơn ${MAX_TEXT_LENGTH.toLocaleString('vi-VN')} ký tự - chỉ đọc phần đầu.`, 5000);
    }
    speaking = true;
    applyPlaybackState('playing');
    showControls();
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
    playbackState = 'idle';
    clearWatchdog();
    hideControls();
    stopRepinLoop();
    chrome.runtime.sendMessage({ target: 'background', type: 'tts/stop' }).catch(() => {});
  }

  function finishSpeaking() {
    speaking = false;
    playbackState = 'idle';
    clearWatchdog();
    hideControls();
    stopRepinLoop();
    dismissToast();
  }

  // ---------------------------------------------------------------------------
  // Event wiring
  // ---------------------------------------------------------------------------

  function onMouseUp(event) {
    if (isOwnElement(event.target)) return;

    const text = selectedText();
    reportSelectionState();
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
    reportSelectionState();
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
  const onSelectionChange = () => scheduleSelectionReport();

  listen(document, 'mouseup', onMouseUp, true);
  listen(document, 'keyup', onKeyUp, true);
  listen(document, 'mousedown', onMouseDown, true);
  listen(document, 'keydown', onKeyDown, true);
  listen(document, 'selectionchange', onSelectionChange);
  listen(window, 'scroll', onScroll, { passive: true });

  // Commands from the background (context menu / global shortcuts). Read
  // actions call startReading(), the same MSG.SPEAK pipeline as the floating
  // button; pause/resume/stop are kept as local actions for completeness.
  function handleCommand(message) {
    const action = message.action;
    if (action === 'read-selection') {
      const text = selectedText() || normaliseRawText(message.text);
      if (!text) {
        showToast('Chưa có đoạn văn bản nào được chọn.', 4000);
        return;
      }
      startReading(text);
      return;
    }
    if (action === 'read-text' || action === 'read-clipboard') {
      const text = normaliseRawText(message.text);
      if (!text) {
        showToast('Clipboard trống - hãy sao chép văn bản trước khi đọc.', 4000);
        return;
      }
      startReading(text);
      return;
    }
    if (action === 'toggle-pause') {
      togglePause();
      return;
    }
    if (action === 'stop') {
      stopReading();
    }
  }

  const onRuntimeMessage = (message) => {
    if (!message || message.target !== 'ui') return;

    if (message.type === 'toast') {
      showToast(message.message || '', Number(message.duration) || 4000);
      return;
    }
    if (message.type === 'command') {
      handleCommand(message);
      return;
    }

    // A paused read is not waiting on the engine: no watchdog while paused.
    if (message.type === 'playback') {
      if (message.state === 'paused' || message.state === 'playing') {
        applyPlaybackState(message.state);
      }
      return;
    }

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
      if (speaking && playbackState !== 'paused') armWatchdog();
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
    if (selectionReportTimer) {
      clearTimeout(selectionReportTimer);
      selectionReportTimer = 0;
    }
    lastReportedSelection = null;
    dismissToast();
    dismissReadButton();
    hideControls();
    speaking = false;
    playbackState = 'idle';
    if (globalThis.__readAloudLite?.teardown === teardown) globalThis.__readAloudLite = null;
  }

  globalThis.__readAloudLite = { version: CONTENT_VERSION, teardown };
})();
