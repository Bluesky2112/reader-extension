import {
  CACHE_MSG,
  DEFAULTS,
  DEFAULT_VOICE_ID,
  EXPECTED_HOST_VERSION,
  MSG,
  PAUSE_DEFAULTS,
  TARGET,
  clampPause,
  clampPopupFontSize,
  clampRate,
  evaluateHostVersion,
  popupThemeOrDefault,
  resolvePopupTheme,
} from './lib/constants.js';
import {
  addSpeechRule,
  formatSpeechDictionary,
  normalizeSpeechDictionary,
} from './lib/speech-rules.js';
import {
  READING_POSITIONS_STORAGE_KEY,
  clearSavedPosition,
  getSavedPosition,
  normalizePageUrl,
} from './lib/article.js';

const $ = (id) => document.getElementById(id);

const enableToggle = $('enableToggle');
const engineSelect = $('engineSelect');
const engineHint = $('engineHint');
const voiceSelect = $('voiceSelect');
const engineDot = $('engineDot');
const engineStatus = $('engineStatus');
const engineDetail = $('engineDetail');
const systemVoiceSelect = $('systemVoiceSelect');
const preloadToggle = $('preloadToggle');
const preloadHint = $('preloadHint');
const rateSlider = $('rate');
const rateLabel = $('val');
const playbackDot = $('playbackDot');
const playbackStatus = $('playbackStatus');
const hostInfo = $('hostInfo');
const hostWarning = $('hostWarning');
const hostWarningDetail = $('hostWarningDetail');
const hostStatus = $('hostStatus');
const docsLink = $('docsLink');
const normalizeSpeechToggle = $('normalizeSpeechToggle');
const normalizeSpeechHint = $('normalizeSpeechHint');
const cleanTextToggle = $('cleanTextToggle');
const cleanTextHint = $('cleanTextHint');
const cleanAbbreviationsToggle = $('cleanAbbreviationsToggle');
const cleanAbbreviationsHint = $('cleanAbbreviationsHint');
const commaPauseSlider = $('commaPause');
const commaPauseLabel = $('valComma');
const sentencePauseSlider = $('sentencePause');
const sentencePauseLabel = $('valSentence');
const newlinePauseSlider = $('newlinePause');
const newlinePauseLabel = $('valNewline');
const smoothCommaToggle = $('smoothCommaToggle');
const smoothCommaHint = $('smoothCommaHint');
const dictionaryText = $('dictionaryText');
const dictionaryStatus = $('dictionaryStatus');
const addDictionaryRuleButton = $('addDictionaryRule');
const saveDictionaryButton = $('saveDictionary');
const clearDictionaryButton = $('clearDictionary');
const resetDictionaryButton = $('resetDictionary');
const readPageButton = $('readPageButton');
const readFromCursorButton = $('readFromCursorButton');
const resumePageButton = $('resumePageButton');
const restartPageButton = $('restartPageButton');
const clearPagePositionButton = $('clearPagePositionButton');
const exportPageButton = $('exportPageButton');
const pageReadHint = $('pageReadHint');
const popupFontSizeSlider = $('popupFontSize');
const popupFontSizeLabel = $('valPopupFontSize');
const popupThemeSelect = $('popupTheme');
const cacheSize = $('cacheSize');
const clearAudioCacheButton = $('clearAudioCache');
const cacheStatus = $('cacheStatus');
const quickTestText = $('quickTestText');
const quickTestButton = $('quickTestButton');
const quickTestStatus = $('quickTestStatus');
const openOptionsLink = $('openOptionsLink');

let settings = { ...DEFAULTS };
let voiceCatalogue = { voices: [], defaultVoice: DEFAULT_VOICE_ID };
let hostState = {
  available: true,
  state: 'connecting',
  modelLoaded: false,
  lastError: '',
  hostVersion: null,
  hostBuild: null,
  expectedHostVersion: EXPECTED_HOST_VERSION,
  hostVersionStatus: 'unknown',
  hostOutdated: false,
};
let playback = { state: 'idle', engine: null };
let dictionaryDirty = false;
let pageTab = null;
let pageTabUrl = '';
let positionStore = {};

const send = (payload) => chrome.runtime.sendMessage({ target: TARGET.BACKGROUND, ...payload });

// ---------------------------------------------------------------------------
// Quick test ("Dán text để nghe thử") - TEXT2SPEAK-20
// ---------------------------------------------------------------------------
//
// The popup speaks pasted text through the normal MSG.SPEAK / MSG.STOP
// pipeline: background attaches the current settings snapshot and offscreen
// runs the same clean/dictionary/normalise steps as page reading. No tab or
// text selection is involved, and nothing here writes settings.

function createQuickTestController({ send, getText, setStatus, setButton, msg = MSG }) {
  let generation = 0;
  let active = false;

  function render() {
    setButton(active ? 'Dừng' : 'Nghe thử', active);
  }

  function deactivate(message, tone = '') {
    generation += 1;
    active = false;
    render();
    if (message) setStatus(message, tone);
  }

  async function speak() {
    const text = String(getText() ?? '').trim();
    if (!text) {
      setStatus('Hãy dán văn bản để nghe thử.', 'error');
      return { action: 'speak', ok: false, error: 'empty' };
    }

    const token = ++generation;
    active = true;
    render();
    setStatus('Đang nghe thử…', '');
    try {
      const response = await send({ type: msg.SPEAK, text });
      if (token !== generation) return { action: 'speak', ok: false, stale: true };
      if (!response || response.ok === false) {
        const error = response?.error || 'lỗi không rõ';
        deactivate(`Không nghe thử được: ${error}.`, 'error');
        return { action: 'speak', ok: false, error };
      }
      return { action: 'speak', ok: true };
    } catch (error) {
      if (token !== generation) return { action: 'speak', ok: false, stale: true };
      const errorText = String(error?.message || error);
      deactivate(`Không kết nối được extension: ${errorText}.`, 'error');
      return { action: 'speak', ok: false, error: errorText };
    }
  }

  async function toggle() {
    if (!active) return speak();

    deactivate('Đã dừng nghe thử.', '');
    try {
      await send({ type: msg.STOP });
      return { action: 'stop', ok: true };
    } catch (error) {
      return { action: 'stop', ok: false, error: String(error?.message || error) };
    }
  }

  function handleEvent(message) {
    if (!message || !active) return false;
    if (message.type === 'error') {
      const error = message.message || 'lỗi không rõ';
      deactivate(`Không nghe thử được: ${error}.`, 'error');
      return true;
    }
    if (message.type === 'stopped' || message.type === 'ended') {
      deactivate(message.type === 'ended' ? 'Đã nghe xong.' : 'Đã dừng nghe thử.', '');
      return true;
    }
    // A page read (tabId is a number) supersedes the popup quick test.
    if (message.type === 'playback' && message.tabId != null) {
      deactivate('Đã dừng nghe thử.', '');
      return true;
    }
    return false;
  }

  function stop() {
    if (!active) return false;
    deactivate('Đã dừng nghe thử.', '');
    return true;
  }

  render();
  return {
    toggle,
    handleEvent,
    stop,
    snapshot: () => ({ active }),
  };
}

function setQuickTestStatus(message, tone = '') {
  if (!quickTestStatus) return;
  quickTestStatus.textContent = message;
  quickTestStatus.className = tone ? `hint ${tone}` : 'hint';
}

const quickTestController = createQuickTestController({
  send: (payload) => send(payload),
  getText: () => (quickTestText ? quickTestText.value : ''),
  setStatus: setQuickTestStatus,
  setButton: (label, active) => {
    if (!quickTestButton) return;
    quickTestButton.textContent = label;
    quickTestButton.setAttribute('aria-pressed', active ? 'true' : 'false');
  },
  msg: { SPEAK: MSG.SPEAK, STOP: MSG.STOP },
});

const ENGINE_HINTS = {
  auto: 'VieNeu chạy qua native messaging khi host đã cài; nếu chưa có host, extension đọc ngay bằng giọng hệ điều hành và báo lý do.',
  native: 'Luôn dùng VieNeu v3 Turbo qua native host. Model 581 MB nạp một lần cho mỗi phiên host; lần đọc đầu có thể chậm vài giây.',
  system: 'Không dùng model. Đọc ngay bằng giọng có sẵn trên máy; chất lượng phụ thuộc giọng đã cài.',
};

function updateEngineHint() {
  engineHint.textContent = ENGINE_HINTS[engineSelect.value] || '';
}

// The native host holds the model in RAM (600-900 MB) for as long as it is
// connected, so preloading is a real trade-off and must be stated, not hidden.
function renderPreloadHint() {
  preloadHint.textContent = preloadToggle.checked
    ? 'Đang bật: model nạp sẵn khi trình duyệt khởi động để bấm là đọc ngay; host chiếm ~600–900 MB RAM khi ấm.'
    : 'Đang tắt: model chỉ nạp ở lần đọc đầu (chậm thêm vài giây); sau khi đọc xong, Chrome đóng audio host (~30 s) và RAM được trả lại.';
}

function renderNormalizeSpeechHint() {
  normalizeSpeechHint.textContent = normalizeSpeechToggle.checked
    ? 'Đang bật: ngày/tháng/năm (10/12/2025), giờ (14:30), % và số thập phân (6,5) được đổi thành chữ trước khi gửi engine.'
    : 'Đang tắt: text gửi engine nguyên văn (từ điển phát âm vẫn được áp dụng).';
}

function renderCleanTextHint() {
  cleanTextHint.textContent = cleanTextToggle.checked
    ? 'Đang bật: bỏ markdown, emoji, URL và email trước khi đọc; giữ dấu câu, xuống dòng và số (6,5; 3.14%; 2023).'
    : 'Đang tắt: không bỏ markdown/emoji/URL/email; từ điển và chuẩn hóa vẫn áp dụng.';
}

function renderCleanAbbreviationsHint() {
  cleanAbbreviationsHint.textContent = cleanAbbreviationsToggle.checked
    ? 'Đang bật: mở rộng viết tắt an toàn (TP.HCM, VD, v.v.…); không đổi từ thường.'
    : 'Đang tắt: giữ nguyên viết tắt trong văn bản.';
}

function renderPauseSlider(slider, label, value, key) {
  const clamped = clampPause(value, key);
  slider.value = clamped;
  label.textContent = String(clamped);
}

function renderPauseSliders(next = settings) {
  renderPauseSlider(commaPauseSlider, commaPauseLabel, next.commaPauseMs, 'commaPauseMs');
  renderPauseSlider(sentencePauseSlider, sentencePauseLabel, next.sentencePauseMs, 'sentencePauseMs');
  renderPauseSlider(newlinePauseSlider, newlinePauseLabel, next.newlinePauseMs, 'newlinePauseMs');
}

function renderSmoothCommaHint() {
  smoothCommaHint.textContent = smoothCommaToggle.checked
    ? 'Đang bật: các mệnh đề ngắn ngăn bởi dấu phẩy/chấm phẩy/hai chấm/gạch ngang được gộp vào một lần đọc nếu tổng ≤ 160 ký tự, giữ nguyên dấu câu; không gộp qua dấu kết câu hay xuống dòng.'
    : 'Đang tắt: tách từng mệnh đề tại phẩy/chấm phẩy/hai chấm/gạch ngang (hành vi cũ).';
}

function setDictionaryStatus(message, tone = '') {
  dictionaryStatus.textContent = message;
  dictionaryStatus.className = tone ? `hint ${tone}` : 'hint';
}

function renderDictionary(rules) {
  const normalized = normalizeSpeechDictionary(rules);
  if (!normalized.ok) {
    dictionaryText.value = formatSpeechDictionary([]);
    dictionaryDirty = false;
    setDictionaryStatus(`Từ điển đã lưu không hợp lệ: ${normalized.error}`, 'error');
    return;
  }
  const list = normalized.rules;
  dictionaryText.value = formatSpeechDictionary(list);
  dictionaryDirty = false;
  setDictionaryStatus(
    list.length ? `Từ điển có ${list.length} rule.` : 'Từ điển trống.',
    '',
  );
}

function persistDictionary(rules) {
  const normalized = normalizeSpeechDictionary(rules);
  if (!normalized.ok) {
    setDictionaryStatus(normalized.error, 'error');
    return null;
  }
  const list = normalized.rules;
  settings.speechDictionary = list;
  chrome.storage.sync.set({ speechDictionary: list });
  dictionaryText.value = formatSpeechDictionary(list);
  dictionaryDirty = false;
  setDictionaryStatus(
    list.length ? `Đã lưu ${list.length} rule.` : 'Đã lưu từ điển trống.',
    'ok',
  );
  return list;
}

function selectedVoiceId() {
  return voiceSelect.value || voiceCatalogue.defaultVoice || DEFAULT_VOICE_ID;
}

function populateVoices(selected) {
  const voices = voiceCatalogue.voices.length
    ? voiceCatalogue.voices
    : [{ id: DEFAULT_VOICE_ID, label: DEFAULT_VOICE_ID }];
  voiceSelect.innerHTML = '';
  for (const voice of voices) {
    const option = document.createElement('option');
    option.value = voice.id;
    // Every catalogue entry is local to this machine; the suffix makes that
    // explicit in the UI instead of being an implicit assumption.
    const offline = voice.offline === false ? '' : ' · offline';
    option.textContent = `${voice.label || voice.id}${offline}`;
    voiceSelect.appendChild(option);
  }
  const wanted = selected && voices.some((voice) => voice.id === selected) ? selected : voiceCatalogue.defaultVoice;
  voiceSelect.value = voices.some((voice) => voice.id === wanted) ? wanted : voices[0].id;
}

function populateSystemVoices(selected) {
  let voices = [];
  try {
    voices = speechSynthesis.getVoices() || [];
  } catch {
    voices = [];
  }
  voices.sort((a, b) => {
    const aVi = String(a.lang || '').toLowerCase().startsWith('vi') ? 1 : 0;
    const bVi = String(b.lang || '').toLowerCase().startsWith('vi') ? 1 : 0;
    return bVi - aVi;
  });

  systemVoiceSelect.innerHTML = '';
  systemVoiceSelect.appendChild(new Option('Tự động (ưu tiên tiếng Việt)', ''));
  for (const voice of voices) {
    systemVoiceSelect.appendChild(new Option(`${voice.name} (${voice.lang})`, voice.name));
  }
  systemVoiceSelect.value = selected || '';
}

function hostVersionLabel() {
  if (!hostState.hostVersion) return 'không rõ phiên bản';
  return `v${hostState.hostVersion}${hostState.hostBuild ? ` (build ${hostState.hostBuild})` : ''}`;
}

function hostVersionNotice() {
  const expected = hostState.expectedHostVersion || EXPECTED_HOST_VERSION;
  const status = hostState.hostVersionStatus;
  if (status === 'missing') {
    return `Host cũ — cần cập nhật: host không báo phiên bản, cần ≥ ${expected}. Chạy scripts\\update-host.ps1 rồi Reload extension.`;
  }
  if (status === 'invalid') {
    return `Host cũ — cần cập nhật: phiên bản host "${hostState.hostVersion}" không hợp lệ, cần ≥ ${expected}. Chạy scripts\\update-host.ps1.`;
  }
  return `Host cũ — cần cập nhật: host ${hostVersionLabel()}, cần ≥ ${expected}. Chạy scripts\\update-host.ps1 rồi Reload extension.`;
}

function renderHostVersion() {
  const outdated = hostState.hostOutdated === true;
  if (hostWarning) {
    hostWarning.hidden = !outdated;
    if (outdated && hostWarningDetail) hostWarningDetail.textContent = hostVersionNotice();
  }
  if (hostStatus) {
    const model = hostState.modelLoaded
      ? 'model đã nạp'
      : hostState.state === 'warming'
        ? 'model đang nạp'
        : 'model chưa nạp';
    hostStatus.textContent = `Host ${hostVersionLabel()} • ${model}`;
  }
}

function renderEngine() {
  const mode = engineSelect.value;
  const state = hostState.state || 'connecting';
  engineDot.className = 'dot';
  renderHostVersion();

  if (mode === 'system') {
    engineDot.classList.add('ready');
    engineStatus.textContent = 'Hệ điều hành';
    engineDetail.textContent = 'Đọc bằng giọng có sẵn trên máy, không cần native host.';
    hostInfo.textContent = 'Host VieNeu: không dùng';
    return;
  }

  if (!hostState.available) {
    engineDot.classList.add(mode === 'native' ? 'error' : 'busy');
    engineStatus.textContent = 'Hệ điều hành (dự phòng)';
    engineDetail.textContent =
      'Chưa cài hoặc không kết nối được native host VieNeu; văn bản vẫn được đọc bằng giọng hệ điều hành.';
    hostInfo.textContent = 'Host VieNeu: chưa sẵn sàng';
    return;
  }

  if (state === 'ready') {
    engineDot.classList.add('ready');
    engineStatus.textContent = 'VieNeu (native)';
    engineDetail.textContent = 'Host đã kết nối và model đã nạp trong bộ nhớ host.';
  } else if (state === 'warming') {
    engineDot.classList.add('busy');
    engineStatus.textContent = 'VieNeu (native)';
    engineDetail.textContent = 'Đang nạp model 581 MB trong host; câu đầu có thể chậm vài giây.';
  } else {
    engineDot.classList.add('busy');
    engineStatus.textContent = 'VieNeu (native)';
    engineDetail.textContent = 'Đang kết nối native host…';
  }
  hostInfo.textContent = `Host VieNeu • ${hostVersionLabel()} • ${voiceCatalogue.voices.length || 0} giọng`;
}

async function refreshVoices() {
  try {
    const response = await send({ type: MSG.VOICES });
    if (response && Array.isArray(response.voices) && response.voices.length) {
      voiceCatalogue = {
        voices: response.voices,
        defaultVoice: response.defaultVoice || DEFAULT_VOICE_ID,
      };
      populateVoices(settings.voiceId);
    }
  } catch {
    // keep the last known catalogue
  }
}

function renderPlayback() {
  if (!playbackDot || !playbackStatus) return;
  const active = playback.state === 'playing' || playback.state === 'paused';
  if (!active) {
    playbackDot.className = 'dot';
    playbackStatus.textContent = 'Chưa đọc';
    return;
  }
  if (playback.state === 'paused') {
    playbackDot.className = 'dot busy';
    playbackStatus.textContent = 'Tạm dừng';
    return;
  }
  playbackDot.className = 'dot ready';
  playbackStatus.textContent =
    playback.engine === 'native' ? 'Đang đọc (VieNeu)' : 'Đang đọc (giọng hệ điều hành)';
}

function setPlayback(state, engine) {
  playback = {
    state: state === 'playing' || state === 'paused' ? state : 'idle',
    engine: state === 'idle' ? null : engine || playback.engine || null,
  };
  renderPlayback();
}

async function refreshStatus() {
  try {
    const response = await send({ type: MSG.STATUS });
    if (response && response.ok !== false) {
      const responseHost = response.host || {};
      const responseNative = response.native || {};
      const rawVersion =
        responseHost.hostVersion ?? responseNative.hostVersion ?? hostState.hostVersion ?? null;
      const version = evaluateHostVersion(
        rawVersion,
        responseHost.expectedHostVersion || responseNative.expectedHostVersion || EXPECTED_HOST_VERSION,
      );
      const reportedKnown = Boolean(version.hostVersion) || Boolean(responseHost.protocol);
      hostState = {
        available: response.native ? response.native.available !== false : response.hostState !== 'unavailable',
        state: response.native?.state || response.hostState || 'connecting',
        modelLoaded: Boolean(response.native?.modelLoaded),
        lastError: response.host?.lastError || '',
        hostVersion: version.hostVersion || null,
        hostBuild: responseHost.hostBuild || responseNative.hostBuild || hostState.hostBuild || null,
        expectedHostVersion: version.expectedVersion,
        hostVersionStatus: reportedKnown ? version.status : 'unknown',
        hostOutdated: reportedKnown ? version.outdated : false,
      };
      if (response.active) {
        setPlayback(response.active.state || 'playing', response.active.engine || response.engine);
      } else {
        setPlayback('idle');
      }
    }
  } catch {
    // keep the last known state
  }
  renderEngine();
}

function warmUp() {
  if (engineSelect.value === 'system') return;
  send({ type: MSG.WARM }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Audio disk cache (TEXT2SPEAK-18)
// ---------------------------------------------------------------------------

function formatCacheBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 MB';
  const megabytes = value / (1024 * 1024);
  return `${megabytes.toFixed(megabytes < 10 ? 2 : 1)} MB`;
}

function cacheErrorText(response) {
  return typeof response?.error === 'string'
    ? response.error
    : response?.error?.message || 'host chưa sẵn sàng';
}

function renderCacheInfo(response) {
  if (!cacheSize) return;
  if (!response || response.ok === false) {
    cacheSize.textContent = `Cache audio: không khả dụng (${cacheErrorText(response)}).`;
    return;
  }
  const files = Number(response.cache_files) || 0;
  const bytes = Number(response.cache_bytes) || 0;
  if (response.cache_enabled === false) {
    cacheSize.textContent = `Cache audio: đang tắt (${files} tệp, ${formatCacheBytes(bytes)}).`;
    return;
  }
  const maxBytes = Number(response.cache_max_bytes) || 0;
  cacheSize.textContent = `Cache audio: ${formatCacheBytes(bytes)} / ${formatCacheBytes(maxBytes)} (${files} tệp).`;
}

function setCacheStatus(message, tone = '') {
  if (!cacheStatus) return;
  cacheStatus.textContent = message;
  cacheStatus.className = tone ? `hint ${tone}` : 'hint';
}

async function refreshCacheInfo() {
  try {
    const response = await send({ type: CACHE_MSG.STATS });
    renderCacheInfo(response);
  } catch (error) {
    renderCacheInfo({ ok: false, error: String(error?.message || error) });
  }
}

async function clearAudioCache() {
  if (clearAudioCacheButton) clearAudioCacheButton.disabled = true;
  setCacheStatus('Đang xóa cache audio…');
  try {
    const response = await send({ type: CACHE_MSG.CLEAR });
    if (!response || response.ok === false) {
      setCacheStatus(`Không xóa được cache audio: ${cacheErrorText(response)}.`, 'error');
      return;
    }
    const files = Number(response.cleared_files) || 0;
    const bytes = Number(response.cleared_bytes) || 0;
    setCacheStatus(`Đã xóa cache audio: ${files} tệp (${formatCacheBytes(bytes)}).`, 'ok');
    await refreshCacheInfo();
  } catch (error) {
    setCacheStatus(`Không xóa được cache audio: ${String(error?.message || error)}.`, 'error');
  } finally {
    if (clearAudioCacheButton) clearAudioCacheButton.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Page reading ("Đọc trang này" + saved position per URL)
// ---------------------------------------------------------------------------

function activePageUrl() {
  return normalizePageUrl(pageTabUrl);
}

// Popup appearance (TEXT2SPEAK-21): font size 12-20px and light/dark/auto
// theme. 'auto' follows prefers-color-scheme; both settings persist in
// chrome.storage.sync and are shared with the options page.
function systemPrefersDark() {
  try {
    return (
      typeof globalThis.matchMedia === 'function' &&
      globalThis.matchMedia('(prefers-color-scheme: dark)').matches === true
    );
  } catch {
    return false;
  }
}

function applyPopupAppearance(next = settings) {
  const size = clampPopupFontSize(next.popupFontSize);
  const theme = popupThemeOrDefault(next.popupTheme);
  const root = document.documentElement;
  if (root) {
    root.style.setProperty('--popup-font-size', `${size}px`);
    root.dataset.theme = resolvePopupTheme(theme, systemPrefersDark());
  }
  if (popupFontSizeSlider) popupFontSizeSlider.value = String(size);
  if (popupFontSizeLabel) popupFontSizeLabel.textContent = String(size);
  if (popupThemeSelect) popupThemeSelect.value = theme;
}

function renderPageReadState(notice = '') {
  if (!readPageButton || !pageReadHint) return;
  const url = activePageUrl();
  const saved = url ? getSavedPosition(positionStore, url) : null;
  const readable = Boolean(url) && Boolean(pageTab) && typeof pageTab.id === 'number';
  readPageButton.disabled = !readable;
  if (readFromCursorButton) readFromCursorButton.disabled = !readable;
  if (exportPageButton) exportPageButton.disabled = !readable;
  resumePageButton.hidden = !saved;
  restartPageButton.hidden = !saved;
  clearPagePositionButton.hidden = !saved;
  if (notice) {
    pageReadHint.textContent = notice;
    return;
  }
  if (!readable) {
    pageReadHint.textContent =
      'Chỉ đọc toàn trang trên trang web http/https - không áp dụng cho trang nội bộ của trình duyệt.';
    return;
  }
  if (saved) {
    pageReadHint.textContent = `Đã lưu vị trí đọc ở đoạn ${saved.index + 1}. Tiếp tục đọc từ đoạn đã dừng hoặc đọc lại từ đầu.`;
    return;
  }
  pageReadHint.textContent =
    'Trích nội dung chính (bỏ menu/chân trang/quảng cáo), highlight đoạn đang đọc, tự cuộn theo và nhớ vị trí đọc theo URL.';
}

async function initPageRead() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    pageTab = Array.isArray(tabs) ? tabs[0] || null : null;
    pageTabUrl = pageTab?.url || '';
  } catch {
    pageTab = null;
    pageTabUrl = '';
  }
  try {
    const stored = await chrome.storage.local.get(READING_POSITIONS_STORAGE_KEY);
    positionStore = stored?.[READING_POSITIONS_STORAGE_KEY] || {};
  } catch {
    positionStore = {};
  }
  renderPageReadState();
}

async function sendReadPageCommand(mode) {
  if (!pageTab || typeof pageTab.id !== 'number') {
    renderPageReadState();
    return;
  }
  try {
    await chrome.tabs.sendMessage(
      pageTab.id,
      { target: TARGET.UI, type: 'command', action: 'read-page', mode },
      { frameId: 0 },
    );
    renderPageReadState(mode === 'resume' ? 'Đang tiếp tục đọc từ đoạn đã dừng…' : 'Đang đọc trang này…');
  } catch {
    renderPageReadState(
      'Không đọc được trang này: trình duyệt chặn extension trên trang nội bộ hoặc trang chưa tải xong.',
    );
  }
}

async function sendReadFromCursorCommand() {
  if (!pageTab || typeof pageTab.id !== 'number') {
    renderPageReadState();
    return;
  }
  try {
    await chrome.tabs.sendMessage(
      pageTab.id,
      { target: TARGET.UI, type: 'command', action: 'read-from-cursor' },
      { frameId: 0 },
    );
    renderPageReadState('Đang đọc từ vị trí con trỏ hoặc đoạn đang chọn…');
  } catch {
    renderPageReadState(
      'Không đọc được từ con trỏ: trình duyệt chặn extension trên trang nội bộ hoặc trang chưa tải xong.',
    );
  }
}

async function sendExportPageCommand() {
  if (!pageTab || typeof pageTab.id !== 'number') {
    renderPageReadState();
    return;
  }
  try {
    await chrome.tabs.sendMessage(
      pageTab.id,
      { target: TARGET.UI, type: 'command', action: 'export-page' },
      { frameId: 0 },
    );
    renderPageReadState('Đang tạo tệp WAV từ trang này…');
  } catch {
    renderPageReadState(
      'Không xuất được WAV cho trang này: trình duyệt chặn extension trên trang nội bộ hoặc trang chưa tải xong.',
    );
  }
}

async function clearPagePosition() {
  const url = activePageUrl();
  if (!url) return;
  try {
    const stored = await chrome.storage.local.get(READING_POSITIONS_STORAGE_KEY);
    const store = stored?.[READING_POSITIONS_STORAGE_KEY] || {};
    positionStore = clearSavedPosition(store, url);
    await chrome.storage.local.set({ [READING_POSITIONS_STORAGE_KEY]: positionStore });
    renderPageReadState('Đã xóa vị trí đọc đã lưu của trang này.');
  } catch {
    renderPageReadState('Không xóa được vị trí đọc đã lưu.');
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

(async function init() {
  settings = { ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) };
  settings = { ...settings, ...(await chrome.storage.sync.get(PAUSE_DEFAULTS)) };
  settings.popupFontSize = clampPopupFontSize(settings.popupFontSize);
  settings.popupTheme = popupThemeOrDefault(settings.popupTheme);
  applyPopupAppearance(settings);

  enableToggle.checked = settings.isEnabled;
  engineSelect.value = ['auto', 'native', 'system'].includes(settings.engine)
    ? settings.engine
    : DEFAULTS.engine;
  rateSlider.value = clampRate(settings.rate);
  rateLabel.textContent = Number(rateSlider.value).toFixed(1);

  populateVoices(settings.voiceId);
  populateSystemVoices(settings.systemVoiceName);
  preloadToggle.checked = settings.preload !== false;
  renderPreloadHint();
  normalizeSpeechToggle.checked = settings.normalizeSpeech !== false;
  renderNormalizeSpeechHint();
  cleanTextToggle.checked = settings.cleanText !== false;
  renderCleanTextHint();
  cleanAbbreviationsToggle.checked = settings.cleanAbbreviations !== false;
  renderCleanAbbreviationsHint();
  renderPauseSliders(settings);
  smoothCommaToggle.checked = settings.smoothComma === true;
  renderSmoothCommaHint();
  renderDictionary(settings.speechDictionary);
  updateEngineHint();
  renderEngine();
  renderPlayback();

  await Promise.all([refreshVoices(), refreshStatus()]);
  await initPageRead();
  warmUp();
  refreshCacheInfo();
})();

readPageButton.addEventListener('click', () => {
  sendReadPageCommand('start');
});

if (readFromCursorButton) {
  readFromCursorButton.addEventListener('click', () => {
    sendReadFromCursorCommand();
  });
}

if (popupFontSizeSlider) {
  popupFontSizeSlider.addEventListener('input', () => {
    const popupFontSize = clampPopupFontSize(popupFontSizeSlider.value);
    settings.popupFontSize = popupFontSize;
    applyPopupAppearance(settings);
    chrome.storage.sync.set({ popupFontSize });
  });
}

if (popupThemeSelect) {
  popupThemeSelect.addEventListener('change', () => {
    const popupTheme = popupThemeOrDefault(popupThemeSelect.value);
    settings.popupTheme = popupTheme;
    applyPopupAppearance(settings);
    chrome.storage.sync.set({ popupTheme });
  });
}

try {
  const colorScheme = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
  colorScheme?.addEventListener?.('change', () => {
    if (popupThemeOrDefault(settings.popupTheme) === 'auto') applyPopupAppearance(settings);
  });
} catch {
  // ignore browsers without matchMedia events
}

resumePageButton.addEventListener('click', () => {
  sendReadPageCommand('resume');
});

restartPageButton.addEventListener('click', () => {
  sendReadPageCommand('start');
});

clearPagePositionButton.addEventListener('click', () => {
  clearPagePosition();
});

if (exportPageButton) {
  exportPageButton.addEventListener('click', () => {
    sendExportPageCommand();
  });
}

if (clearAudioCacheButton) {
  clearAudioCacheButton.addEventListener('click', () => {
    clearAudioCache();
  });
}

enableToggle.addEventListener('change', () => {
  chrome.storage.sync.set({ isEnabled: enableToggle.checked });
});

engineSelect.addEventListener('change', () => {
  chrome.storage.sync.set({ engine: engineSelect.value });
  updateEngineHint();
  renderEngine();
  warmUp();
});

voiceSelect.addEventListener('change', () => {
  settings.voiceId = selectedVoiceId();
  chrome.storage.sync.set({ voiceId: settings.voiceId });
  warmUp();
});

systemVoiceSelect.addEventListener('change', () => {
  chrome.storage.sync.set({ systemVoiceName: systemVoiceSelect.value });
});

preloadToggle.addEventListener('change', () => {
  // background.js watches this flag: turning it off stops playback and closes
  // the offscreen document, which is what actually frees the host's RAM.
  chrome.storage.sync.set({ preload: preloadToggle.checked });
  renderPreloadHint();
});

rateSlider.addEventListener('input', () => {
  const rate = clampRate(rateSlider.value);
  rateLabel.textContent = rate.toFixed(1);
  chrome.storage.sync.set({ rate });
});

normalizeSpeechToggle.addEventListener('change', () => {
  chrome.storage.sync.set({ normalizeSpeech: normalizeSpeechToggle.checked });
  renderNormalizeSpeechHint();
});

cleanTextToggle.addEventListener('change', () => {
  settings.cleanText = cleanTextToggle.checked;
  chrome.storage.sync.set({ cleanText: cleanTextToggle.checked });
  renderCleanTextHint();
});

cleanAbbreviationsToggle.addEventListener('change', () => {
  settings.cleanAbbreviations = cleanAbbreviationsToggle.checked;
  chrome.storage.sync.set({ cleanAbbreviations: cleanAbbreviationsToggle.checked });
  renderCleanAbbreviationsHint();
});

commaPauseSlider.addEventListener('input', () => {
  const commaPauseMs = clampPause(commaPauseSlider.value, 'commaPauseMs');
  settings.commaPauseMs = commaPauseMs;
  commaPauseLabel.textContent = String(commaPauseMs);
  chrome.storage.sync.set({ commaPauseMs });
});

sentencePauseSlider.addEventListener('input', () => {
  const sentencePauseMs = clampPause(sentencePauseSlider.value, 'sentencePauseMs');
  settings.sentencePauseMs = sentencePauseMs;
  sentencePauseLabel.textContent = String(sentencePauseMs);
  chrome.storage.sync.set({ sentencePauseMs });
});

newlinePauseSlider.addEventListener('input', () => {
  const newlinePauseMs = clampPause(newlinePauseSlider.value, 'newlinePauseMs');
  settings.newlinePauseMs = newlinePauseMs;
  newlinePauseLabel.textContent = String(newlinePauseMs);
  chrome.storage.sync.set({ newlinePauseMs });
});

smoothCommaToggle.addEventListener('change', () => {
  settings.smoothComma = smoothCommaToggle.checked;
  chrome.storage.sync.set({ smoothComma: smoothCommaToggle.checked });
  renderSmoothCommaHint();
});

dictionaryText.addEventListener('input', () => {
  dictionaryDirty = true;
  setDictionaryStatus('Có thay đổi chưa lưu - bấm Lưu để kiểm tra và áp dụng.', '');
});

saveDictionaryButton.addEventListener('click', () => {
  persistDictionary(dictionaryText.value);
});

addDictionaryRuleButton.addEventListener('click', () => {
  const parsed = normalizeSpeechDictionary(dictionaryText.value);
  if (!parsed.ok) {
    setDictionaryStatus(parsed.error, 'error');
    return;
  }
  const added = addSpeechRule(parsed.rules, {
    find: 'OpenAI',
    replace: 'ô pần ai',
    mode: 'literal',
    wholeWord: true,
    caseSensitive: false,
  });
  if (!added.ok) {
    setDictionaryStatus(added.error, 'error');
    return;
  }
  dictionaryText.value = formatSpeechDictionary(added.rules);
  dictionaryDirty = true;
  setDictionaryStatus('Đã thêm rule mẫu - sửa find/replace rồi bấm Lưu.', '');
});

clearDictionaryButton.addEventListener('click', () => {
  persistDictionary([]);
});

resetDictionaryButton.addEventListener('click', () => {
  const reset = persistDictionary(DEFAULTS.speechDictionary);
  if (reset) setDictionaryStatus('Đã khôi phục từ điển mặc định (trống).', 'ok');
});

docsLink.addEventListener('click', (event) => {
  event.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL('docs/native-host.md') });
});

openOptionsLink.addEventListener('click', (event) => {
  event.preventDefault();
  if (typeof chrome.runtime.openOptionsPage === 'function') {
    chrome.runtime.openOptionsPage();
    return;
  }
  chrome.tabs.create({ url: chrome.runtime.getURL('options.html') });
});

quickTestButton.addEventListener('click', () => {
  quickTestController.toggle();
});

try {
  speechSynthesis.addEventListener('voiceschanged', () => {
    populateSystemVoices(systemVoiceSelect.value);
  });
} catch {
  // ignore
}

// Keep the popup controls (especially the rate slider) in sync when settings
// are changed from another popup window or while a read is active.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') {
    if (changes[READING_POSITIONS_STORAGE_KEY]) {
      positionStore = changes[READING_POSITIONS_STORAGE_KEY].newValue || {};
      renderPageReadState();
    }
    return;
  }
  if (area !== 'sync') return;
  if (changes.isEnabled) enableToggle.checked = changes.isEnabled.newValue !== false;
  if (changes.engine) {
    engineSelect.value = changes.engine.newValue || DEFAULTS.engine;
    updateEngineHint();
    renderEngine();
  }
  if (changes.preload) {
    preloadToggle.checked = changes.preload.newValue !== false;
    renderPreloadHint();
  }
  if (changes.rate) {
    const rate = clampRate(changes.rate.newValue);
    settings.rate = rate;
    rateSlider.value = rate;
    rateLabel.textContent = Number(rate).toFixed(1);
  }
  if (changes.popupFontSize) {
    settings.popupFontSize = clampPopupFontSize(changes.popupFontSize.newValue);
    applyPopupAppearance(settings);
  }
  if (changes.popupTheme) {
    settings.popupTheme = popupThemeOrDefault(changes.popupTheme.newValue);
    applyPopupAppearance(settings);
  }
  if (changes.voiceId) {
    settings.voiceId = changes.voiceId.newValue || DEFAULT_VOICE_ID;
    populateVoices(settings.voiceId);
  }
  if (changes.systemVoiceName) {
    settings.systemVoiceName = changes.systemVoiceName.newValue || '';
    systemVoiceSelect.value = settings.systemVoiceName;
  }
  if (changes.normalizeSpeech) {
    normalizeSpeechToggle.checked = changes.normalizeSpeech.newValue !== false;
    settings.normalizeSpeech = normalizeSpeechToggle.checked;
    renderNormalizeSpeechHint();
  }
  if (changes.cleanText) {
    cleanTextToggle.checked = changes.cleanText.newValue !== false;
    settings.cleanText = cleanTextToggle.checked;
    renderCleanTextHint();
  }
  if (changes.cleanAbbreviations) {
    cleanAbbreviationsToggle.checked = changes.cleanAbbreviations.newValue !== false;
    settings.cleanAbbreviations = cleanAbbreviationsToggle.checked;
    renderCleanAbbreviationsHint();
  }
  if (changes.speechDictionary) {
    const normalized = normalizeSpeechDictionary(changes.speechDictionary.newValue);
    settings.speechDictionary = normalized.ok ? normalized.rules : [];
    if (!dictionaryDirty && document.activeElement !== dictionaryText) {
      renderDictionary(changes.speechDictionary.newValue);
    }
  }
  if (changes.commaPauseMs) {
    settings.commaPauseMs = clampPause(changes.commaPauseMs.newValue, 'commaPauseMs');
    renderPauseSlider(commaPauseSlider, commaPauseLabel, settings.commaPauseMs, 'commaPauseMs');
  }
  if (changes.sentencePauseMs) {
    settings.sentencePauseMs = clampPause(changes.sentencePauseMs.newValue, 'sentencePauseMs');
    renderPauseSlider(
      sentencePauseSlider,
      sentencePauseLabel,
      settings.sentencePauseMs,
      'sentencePauseMs',
    );
  }
  if (changes.newlinePauseMs) {
    settings.newlinePauseMs = clampPause(changes.newlinePauseMs.newValue, 'newlinePauseMs');
    renderPauseSlider(newlinePauseSlider, newlinePauseLabel, settings.newlinePauseMs, 'newlinePauseMs');
  }
  if (changes.smoothComma) {
    smoothCommaToggle.checked = changes.smoothComma.newValue === true;
    settings.smoothComma = smoothCommaToggle.checked;
    renderSmoothCommaHint();
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.target !== TARGET.UI) return;

  if (message.type === 'export') {
    if (message.state === 'done') {
      renderPageReadState(`Đã tải tệp WAV: ${message.filename}`);
    } else if (message.state === 'error') {
      renderPageReadState(message.error || 'Không xuất được tệp WAV.');
    }
    return;
  }

  if (message.type === 'playback') {
    quickTestController.handleEvent(message);
    if (message.state === 'playing' || message.state === 'paused') {
      setPlayback(message.state, message.engine);
    } else {
      setPlayback('idle');
    }
    return;
  }

  if (message.type === 'stopped' || message.type === 'ended' || message.type === 'error') {
    quickTestController.handleEvent(message);
    setPlayback('idle');
    return;
  }

  if (message.type === 'host') {
    const nextVersion = typeof message.hostVersion === 'string' ? message.hostVersion : hostState.hostVersion;
    const version = evaluateHostVersion(
      nextVersion,
      message.expectedHostVersion || hostState.expectedHostVersion || EXPECTED_HOST_VERSION,
    );
    const reported = typeof message.hostVersionStatus === 'string' || 'hostVersion' in message;
    hostState = {
      ...hostState,
      available: message.state !== 'unavailable',
      state: message.state || hostState.state,
      modelLoaded: Boolean(message.modelLoaded ?? hostState.modelLoaded),
      lastError: message.message || hostState.lastError,
      ...(reported
        ? {
            hostVersion: version.hostVersion || null,
            hostBuild: typeof message.hostBuild === 'string' ? message.hostBuild : hostState.hostBuild,
            expectedHostVersion: version.expectedVersion,
            hostVersionStatus: version.status,
            hostOutdated: version.outdated,
          }
        : {}),
    };
    renderEngine();
    return;
  }

  if (message.type === 'voices') {
    refreshVoices();
    return;
  }

  if (message.type === 'engine') {
    if (message.engine === 'system' && message.reason === 'native-unavailable') {
      hostState = { ...hostState, available: false, state: 'unavailable' };
      renderEngine();
    }
    return;
  }

  if (message.type === 'status') {
    hostState = {
      ...hostState,
      // A status event may omit `error`; dropping it would blank the card while
      // the engine is still failed.
      error: message.error ?? hostState.error,
    };
    if (message.error) {
      engineDot.className = 'dot error';
      engineStatus.textContent = message.error;
    }
    renderEngine();
    return;
  }

  if (message.type === 'ready') {
    hostState = { ...hostState, state: 'ready' };
    renderEngine();
  }
});
