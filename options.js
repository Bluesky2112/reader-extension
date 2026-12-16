// Options page (TEXT2SPEAK-20).
//
// Central UI for every stored setting: engine/voice/rate/preload/system voice,
// pronunciation dictionary (add/edit/delete/reset), punctuation pauses + smooth
// reading, text cleaning, cache stats/clear, native host version status, and
// strict versioned JSON export/import/reset. Settings use the same
// chrome.storage.sync keys as the popup/background/offscreen (lib/settings.js).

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
  SETTINGS_EXPORT_FILENAME,
  SETTINGS_KEYS,
  importSettings,
  resetSettings,
  serializeSettingsExport,
  settingsFromStorage,
} from './lib/settings.js';
import {
  addSpeechRule,
  normalizeSpeechDictionary,
  removeSpeechRule,
  updateSpeechRule,
} from './lib/speech-rules.js';

const $ = (id) => document.getElementById(id);

const hostWarning = $('hostWarning');
const hostWarningDetail = $('hostWarningDetail');
const hostDot = $('hostDot');
const hostStatus = $('hostStatus');
const engineDetail = $('engineDetail');
const hostInfo = $('hostInfo');
const hostVersion = $('hostVersion');

const enableToggle = $('enableToggle');
const engineSelect = $('engineSelect');
const engineHint = $('engineHint');
const voiceSelect = $('voiceSelect');
const systemVoiceSelect = $('systemVoiceSelect');
const rateSlider = $('rate');
const rateLabel = $('val');
const preloadToggle = $('preloadToggle');
const preloadHint = $('preloadHint');
const normalizeSpeechToggle = $('normalizeSpeechToggle');
const normalizeSpeechHint = $('normalizeSpeechHint');
const cleanTextToggle = $('cleanTextToggle');
const cleanTextHint = $('cleanTextHint');
const cleanAbbreviationsToggle = $('cleanAbbreviationsToggle');
const cleanAbbreviationsHint = $('cleanAbbreviationsHint');
const popupFontSizeSlider = $('popupFontSize');
const popupFontSizeLabel = $('valPopupFontSize');
const popupThemeSelect = $('popupTheme');

const commaPauseSlider = $('commaPause');
const commaPauseLabel = $('valComma');
const sentencePauseSlider = $('sentencePause');
const sentencePauseLabel = $('valSentence');
const newlinePauseSlider = $('newlinePause');
const newlinePauseLabel = $('valNewline');
const smoothCommaToggle = $('smoothCommaToggle');
const smoothCommaHint = $('smoothCommaHint');

const dictionaryList = $('dictionaryList');
const dictionaryFind = $('dictionaryFind');
const dictionaryReplace = $('dictionaryReplace');
const dictionaryMode = $('dictionaryMode');
const dictionaryWholeWord = $('dictionaryWholeWord');
const dictionaryCaseSensitive = $('dictionaryCaseSensitive');
const dictionarySaveRule = $('dictionarySaveRule');
const dictionaryCancelEdit = $('dictionaryCancelEdit');
const dictionaryReset = $('dictionaryReset');
const dictionaryStatus = $('dictionaryStatus');

const settingsJson = $('settingsJson');
const exportSettingsButton = $('exportSettingsButton');
const copySettingsButton = $('copySettingsButton');
const importSettingsButton = $('importSettingsButton');
const resetSettingsButton = $('resetSettingsButton');
const importSettingsFile = $('importSettingsFile');
const importExportStatus = $('importExportStatus');

const cacheSize = $('cacheSize');
const refreshCacheButton = $('refreshCacheButton');
const clearAudioCacheButton = $('clearAudioCache');
const cacheStatus = $('cacheStatus');

let settings = settingsFromStorage({});
let voiceCatalogue = { voices: [], defaultVoice: DEFAULT_VOICE_ID };
let editingDictionaryIndex = -1;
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

const send = (payload) => chrome.runtime.sendMessage({ target: TARGET.BACKGROUND, ...payload });

const ENGINE_HINTS = {
  auto: 'VieNeu chạy qua native messaging khi host đã cài; nếu chưa có host, extension đọc ngay bằng giọng hệ điều hành và báo lý do.',
  native: 'Luôn dùng VieNeu v3 Turbo qua native host. Model 581 MB nạp một lần cho mỗi phiên host; lần đọc đầu có thể chậm vài giây.',
  system: 'Không dùng model. Đọc ngay bằng giọng có sẵn trên máy; chất lượng phụ thuộc giọng đã cài.',
};

// ---------------------------------------------------------------------------
// Hints / status helpers
// ---------------------------------------------------------------------------

function updateEngineHint() {
  engineHint.textContent = ENGINE_HINTS[engineSelect.value] || '';
}

function renderSettingHints() {
  updateEngineHint();
  preloadHint.textContent = preloadToggle.checked
    ? 'Đang bật: model nạp sẵn khi trình duyệt khởi động để bấm là đọc ngay; host chiếm ~600–900 MB RAM khi ấm.'
    : 'Đang tắt: model chỉ nạp ở lần đọc đầu (chậm thêm vài giây); sau khi đọc xong, Chrome đóng audio host (~30 s) và RAM được trả lại.';
  normalizeSpeechHint.textContent = normalizeSpeechToggle.checked
    ? 'Đang bật: ngày/tháng/năm (10/12/2025), giờ (14:30), % và số thập phân (6,5) được đổi thành chữ trước khi gửi engine.'
    : 'Đang tắt: text gửi engine nguyên văn (từ điển phát âm vẫn được áp dụng).';
  cleanTextHint.textContent = cleanTextToggle.checked
    ? 'Đang bật: bỏ markdown, emoji, URL và email trước khi đọc; giữ dấu câu, xuống dòng và số (6,5; 3.14%; 2023).'
    : 'Đang tắt: không bỏ markdown/emoji/URL/email; từ điển và chuẩn hóa vẫn áp dụng.';
  cleanAbbreviationsHint.textContent = cleanAbbreviationsToggle.checked
    ? 'Đang bật: mở rộng viết tắt an toàn (TP.HCM, VD, v.v.…); không đổi từ thường.'
    : 'Đang tắt: giữ nguyên viết tắt trong văn bản.';
  smoothCommaHint.textContent = smoothCommaToggle.checked
    ? 'Đang bật: các mệnh đề ngắn ngăn bởi dấu phẩy/chấm phẩy/hai chấm/gạch ngang được gộp vào một lần đọc nếu tổng ≤ 160 ký tự, giữ nguyên dấu câu; không gộp qua dấu kết câu hay xuống dòng.'
    : 'Đang tắt: tách từng mệnh đề tại phẩy/chấm phẩy/hai chấm/gạch ngang (hành vi cũ).';
}

function setStatus(element, message, tone = '') {
  if (!element) return;
  element.textContent = message;
  element.className = tone ? `hint ${tone}` : 'hint';
}

function setDictionaryStatus(message, tone = '') {
  setStatus(dictionaryStatus, message, tone);
}

function setImportExportStatus(message, tone = '') {
  setStatus(importExportStatus, message, tone);
}

function setCacheStatus(message, tone = '') {
  setStatus(cacheStatus, message, tone);
}

// ---------------------------------------------------------------------------
// Voices
// ---------------------------------------------------------------------------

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
    const offline = voice.offline === false ? '' : ' · offline';
    option.textContent = `${voice.label || voice.id}${offline}`;
    voiceSelect.appendChild(option);
  }
  const wanted =
    selected && voices.some((voice) => voice.id === selected) ? selected : voiceCatalogue.defaultVoice;
  voiceSelect.value = voices.some((voice) => voice.id === wanted) ? wanted : voices[0].id;
}

function systemVoices() {
  try {
    if (typeof speechSynthesis === 'undefined' || typeof speechSynthesis.getVoices !== 'function') {
      return [];
    }
    return speechSynthesis.getVoices() || [];
  } catch {
    return [];
  }
}

function populateSystemVoices(selected) {
  const voices = systemVoices().slice().sort((a, b) => {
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

function warmUp() {
  if (engineSelect.value === 'system' || !preloadToggle.checked) return;
  send({ type: MSG.WARM }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Host status + version
// ---------------------------------------------------------------------------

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

function renderHostStatus() {
  const outdated = hostState.hostOutdated === true;
  if (hostWarning) {
    hostWarning.hidden = !outdated;
    if (outdated && hostWarningDetail) hostWarningDetail.textContent = hostVersionNotice();
  }

  const mode = engineSelect.value || settings.engine;
  const state = hostState.state || 'connecting';
  const expected = hostState.expectedHostVersion || EXPECTED_HOST_VERSION;
  hostDot.className = 'dot';

  if (hostVersion) {
    hostVersion.textContent = `Phiên bản host: ${hostVersionLabel()} • yêu cầu ≥ ${expected}`;
  }

  if (mode === 'system') {
    hostDot.classList.add('ready');
    hostStatus.textContent = 'Hệ điều hành';
    engineDetail.textContent = 'Đọc bằng giọng có sẵn trên máy, không cần native host.';
    hostInfo.textContent = 'Host VieNeu: không dùng';
    return;
  }

  if (!hostState.available) {
    hostDot.classList.add(mode === 'native' ? 'error' : 'busy');
    hostStatus.textContent = 'Hệ điều hành (dự phòng)';
    engineDetail.textContent =
      'Chưa cài hoặc không kết nối được native host VieNeu; văn bản vẫn được đọc bằng giọng hệ điều hành.';
    hostInfo.textContent = 'Host VieNeu: chưa sẵn sàng';
    return;
  }

  if (state === 'ready') {
    hostDot.classList.add('ready');
    hostStatus.textContent = 'VieNeu (native) — sẵn sàng';
    engineDetail.textContent = 'Host đã kết nối và model đã nạp trong bộ nhớ host.';
  } else if (state === 'warming') {
    hostDot.classList.add('busy');
    hostStatus.textContent = 'VieNeu (native) — đang nạp model';
    engineDetail.textContent = 'Đang nạp model 581 MB trong host; câu đầu có thể chậm vài giây.';
  } else {
    hostDot.classList.add('busy');
    hostStatus.textContent = 'VieNeu (native) — đang kết nối';
    engineDetail.textContent = 'Đang kết nối native host…';
  }
  const model = hostState.modelLoaded
    ? 'model đã nạp'
    : state === 'warming'
      ? 'model đang nạp'
      : 'model chưa nạp';
  hostInfo.textContent = `Host VieNeu • ${hostVersionLabel()} • ${model}`;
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
        responseHost.expectedHostVersion ||
          responseNative.expectedHostVersion ||
          EXPECTED_HOST_VERSION,
      );
      const reportedKnown = Boolean(version.hostVersion) || Boolean(responseHost.protocol);
      hostState = {
        available: response.native
          ? response.native.available !== false
          : response.hostState !== 'unavailable',
        state: response.native?.state || response.hostState || 'connecting',
        modelLoaded: Boolean(response.native?.modelLoaded),
        lastError: response.host?.lastError || '',
        hostVersion: version.hostVersion || null,
        hostBuild:
          responseHost.hostBuild || responseNative.hostBuild || hostState.hostBuild || null,
        expectedHostVersion: version.expectedVersion,
        hostVersionStatus: reportedKnown ? version.status : 'unknown',
        hostOutdated: reportedKnown ? version.outdated : false,
      };
    }
  } catch {
    // keep the last known state
  }
  renderHostStatus();
}

// ---------------------------------------------------------------------------
// Settings rendering / persistence
// ---------------------------------------------------------------------------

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

// Shared popup appearance (TEXT2SPEAK-21): font size 12-20px + light/dark/auto
// theme. The theme also applies to this options page ('auto' follows
// prefers-color-scheme); the popup reads the same chrome.storage.sync keys.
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

function applyOptionsAppearance(next = settings) {
  const size = clampPopupFontSize(next.popupFontSize);
  const theme = popupThemeOrDefault(next.popupTheme);
  const root = document.documentElement;
  if (root) root.dataset.theme = resolvePopupTheme(theme, systemPrefersDark());
  if (popupFontSizeSlider) popupFontSizeSlider.value = String(size);
  if (popupFontSizeLabel) popupFontSizeLabel.textContent = String(size);
  if (popupThemeSelect) popupThemeSelect.value = theme;
}

function renderAllSettings() {
  const current = settingsFromStorage(settings);
  settings = current;

  enableToggle.checked = current.isEnabled;
  engineSelect.value = current.engine;
  rateSlider.value = clampRate(current.rate);
  rateLabel.textContent = Number(rateSlider.value).toFixed(1);
  preloadToggle.checked = current.preload;
  normalizeSpeechToggle.checked = current.normalizeSpeech;
  cleanTextToggle.checked = current.cleanText;
  cleanAbbreviationsToggle.checked = current.cleanAbbreviations;
  renderPauseSliders(current);
  smoothCommaToggle.checked = current.smoothComma;
  applyOptionsAppearance(current);

  populateVoices(current.voiceId);
  populateSystemVoices(current.systemVoiceName);
  renderDictionary();
  renderSettingHints();
  renderHostStatus();
}

async function loadSettings() {
  const [base, pauses] = await Promise.all([
    chrome.storage.sync.get(DEFAULTS),
    chrome.storage.sync.get(PAUSE_DEFAULTS),
  ]);
  settings = settingsFromStorage({ ...base, ...pauses });
  renderAllSettings();
}

// ---------------------------------------------------------------------------
// Pronunciation dictionary CRUD
// ---------------------------------------------------------------------------

function currentRules() {
  const normalized = normalizeSpeechDictionary(settings.speechDictionary);
  return normalized.ok ? normalized.rules : [];
}

function resetDictionaryForm() {
  editingDictionaryIndex = -1;
  if (dictionaryFind) dictionaryFind.value = '';
  if (dictionaryReplace) dictionaryReplace.value = '';
  if (dictionaryMode) dictionaryMode.value = 'literal';
  if (dictionaryWholeWord) {
    dictionaryWholeWord.checked = true;
    dictionaryWholeWord.disabled = false;
  }
  if (dictionaryCaseSensitive) dictionaryCaseSensitive.checked = false;
  if (dictionarySaveRule) dictionarySaveRule.textContent = 'Thêm rule';
  if (dictionaryCancelEdit) dictionaryCancelEdit.hidden = true;
}

function renderDictionary() {
  const rules = currentRules();
  dictionaryList.innerHTML = '';

  if (!rules.length) {
    const empty = document.createElement('p');
    empty.className = 'hint rule-empty';
    empty.textContent = 'Từ điển trống — thêm rule bên dưới hoặc khôi phục mặc định.';
    dictionaryList.appendChild(empty);
    return;
  }

  rules.forEach((rule, index) => {
    const row = document.createElement('div');
    row.className = 'rule-row';

    const main = document.createElement('div');
    main.className = 'rule-main';
    const text = document.createElement('div');
    text.className = 'rule-text';
    const code = document.createElement('code');
    code.textContent = `${rule.find} → ${rule.replace || '(xóa)'}`;
    text.appendChild(code);
    main.appendChild(text);

    const meta = document.createElement('span');
    meta.className = 'rule-meta';
    const metaParts = [rule.mode === 'regex' ? 'regex' : 'literal'];
    if (rule.mode === 'literal' && rule.wholeWord) metaParts.push('whole-word');
    if (rule.caseSensitive) metaParts.push('phân biệt hoa thường');
    meta.textContent = metaParts.join(' · ');
    main.appendChild(meta);
    row.appendChild(main);

    const actions = document.createElement('div');
    actions.className = 'rule-actions';
    const editButton = document.createElement('button');
    editButton.type = 'button';
    editButton.textContent = 'Sửa';
    editButton.addEventListener('click', () => editDictionaryRule(index));
    const deleteButton = document.createElement('button');
    deleteButton.type = 'button';
    deleteButton.className = 'danger';
    deleteButton.textContent = 'Xóa';
    deleteButton.addEventListener('click', () => deleteDictionaryRule(index));
    actions.appendChild(editButton);
    actions.appendChild(deleteButton);
    row.appendChild(actions);

    dictionaryList.appendChild(row);
  });
}

function editDictionaryRule(index) {
  const rules = currentRules();
  const rule = rules[index];
  if (!rule) return;
  editingDictionaryIndex = index;
  dictionaryFind.value = rule.find;
  dictionaryReplace.value = rule.replace || '';
  dictionaryMode.value = rule.mode === 'regex' ? 'regex' : 'literal';
  dictionaryWholeWord.checked = rule.mode === 'literal' ? rule.wholeWord !== false : true;
  dictionaryWholeWord.disabled = rule.mode === 'regex';
  dictionaryCaseSensitive.checked = rule.caseSensitive === true;
  dictionarySaveRule.textContent = 'Lưu rule';
  dictionaryCancelEdit.hidden = false;
  setDictionaryStatus(`Đang sửa rule ${index + 1}; bấm Lưu rule để áp dụng.`, '');
}

function persistDictionary(rules) {
  const normalized = normalizeSpeechDictionary(rules);
  if (!normalized.ok) {
    setDictionaryStatus(normalized.error, 'error');
    return null;
  }
  settings.speechDictionary = normalized.rules;
  chrome.storage.sync.set({ speechDictionary: normalized.rules });
  renderDictionary();
  return normalized.rules;
}

function saveDictionaryRule() {
  const rule = {
    find: dictionaryFind.value,
    replace: dictionaryReplace.value,
    mode: dictionaryMode.value === 'regex' ? 'regex' : 'literal',
    wholeWord: dictionaryWholeWord.checked,
    caseSensitive: dictionaryCaseSensitive.checked,
  };
  const wasEditing = editingDictionaryIndex >= 0;
  const result = wasEditing
    ? updateSpeechRule(settings.speechDictionary, editingDictionaryIndex, rule)
    : addSpeechRule(settings.speechDictionary, rule);
  if (!result.ok) {
    setDictionaryStatus(result.error, 'error');
    return;
  }
  const saved = persistDictionary(result.rules);
  if (!saved) return;
  resetDictionaryForm();
  setDictionaryStatus(
    wasEditing
      ? `Đã cập nhật rule; từ điển hiện có ${saved.length} rule.`
      : `Đã thêm rule; từ điển hiện có ${saved.length} rule.`,
    'ok',
  );
}

function deleteDictionaryRule(index) {
  const result = removeSpeechRule(settings.speechDictionary, index);
  if (!result.ok) {
    setDictionaryStatus(result.error, 'error');
    return;
  }
  const saved = persistDictionary(result.rules);
  if (!saved) return;
  resetDictionaryForm();
  setDictionaryStatus(`Đã xóa rule; từ điển còn ${saved.length} rule.`, 'ok');
}

function resetDictionary() {
  const saved = persistDictionary(DEFAULTS.speechDictionary);
  if (!saved) return;
  resetDictionaryForm();
  setDictionaryStatus('Đã khôi phục từ điển mặc định (trống).', 'ok');
}

// ---------------------------------------------------------------------------
// Import / export / reset all settings
// ---------------------------------------------------------------------------

function downloadSettingsFile(text) {
  try {
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = SETTINGS_EXPORT_FILENAME;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // already revoked
      }
    }, 1000);
    return true;
  } catch {
    return false;
  }
}

function exportSettingsToFile() {
  const text = serializeSettingsExport(settings);
  settingsJson.value = text;
  const downloaded = downloadSettingsFile(text);
  setImportExportStatus(
    downloaded
      ? `Đã xuất cấu hình và tải tệp ${SETTINGS_EXPORT_FILENAME}.`
      : 'Đã tạo JSON trong ô bên dưới nhưng trình duyệt không cho tải tệp tự động — hãy sao chép nội dung.',
    downloaded ? 'ok' : 'error',
  );
}

async function copySettingsToClipboard() {
  const text = serializeSettingsExport(settings);
  settingsJson.value = text;
  try {
    if (globalThis.navigator?.clipboard?.writeText) {
      await globalThis.navigator.clipboard.writeText(text);
      setImportExportStatus('Đã sao chép JSON cấu hình vào clipboard.', 'ok');
      return;
    }
  } catch {
    // fall through to the textarea copy command
  }
  try {
    settingsJson.focus();
    settingsJson.select();
    if (typeof document.execCommand === 'function' && document.execCommand('copy')) {
      setImportExportStatus('Đã sao chép JSON cấu hình vào clipboard.', 'ok');
      return;
    }
  } catch {
    // blocked
  }
  setImportExportStatus(
    'Không sao chép được tự động — hãy chọn nội dung ô JSON và sao chép thủ công.',
    'error',
  );
}

async function importSettingsFromText() {
  const result = importSettings(settingsJson.value);
  if (!result.ok) {
    setImportExportStatus(result.error, 'error');
    return result;
  }
  settings = settingsFromStorage(result.settings);
  try {
    await chrome.storage.sync.set(settings);
  } catch (error) {
    const errorText = `Không lưu được cấu hình: ${String(error?.message || error)}`;
    setImportExportStatus(errorText, 'error');
    return { ok: false, error: errorText };
  }
  renderAllSettings();
  resetDictionaryForm();
  settingsJson.value = serializeSettingsExport(settings);
  setImportExportStatus('Đã nhập cấu hình từ JSON và áp dụng ngay.', 'ok');
  return result;
}

async function importSettingsFromFile(file) {
  if (!file) return;
  try {
    const text =
      typeof file.text === 'function'
        ? await file.text()
        : await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('Không đọc được tệp.'));
            reader.readAsText(file);
          });
    settingsJson.value = text;
    await importSettingsFromText();
  } catch (error) {
    setImportExportStatus(`Không đọc được tệp JSON: ${String(error?.message || error)}.`, 'error');
  }
}

async function resetAllSettings() {
  settings = resetSettings();
  try {
    await chrome.storage.sync.set(settings);
  } catch (error) {
    setImportExportStatus(`Không lưu được cấu hình mặc định: ${String(error?.message || error)}.`, 'error');
    return;
  }
  renderAllSettings();
  resetDictionaryForm();
  settingsJson.value = serializeSettingsExport(settings);
  setImportExportStatus('Đã khôi phục toàn bộ cấu hình mặc định.', 'ok');
}

// ---------------------------------------------------------------------------
// Audio disk cache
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
// Wiring
// ---------------------------------------------------------------------------

(async function init() {
  await loadSettings();
  settingsJson.value = serializeSettingsExport(settings);
  renderHostStatus();

  enableToggle.addEventListener('change', () => {
    settings.isEnabled = enableToggle.checked;
    chrome.storage.sync.set({ isEnabled: enableToggle.checked });
  });

  engineSelect.addEventListener('change', () => {
    settings.engine = engineSelect.value;
    chrome.storage.sync.set({ engine: engineSelect.value });
    updateEngineHint();
    renderHostStatus();
    warmUp();
  });

  voiceSelect.addEventListener('change', () => {
    settings.voiceId = selectedVoiceId();
    chrome.storage.sync.set({ voiceId: settings.voiceId });
    warmUp();
  });

  systemVoiceSelect.addEventListener('change', () => {
    settings.systemVoiceName = systemVoiceSelect.value;
    chrome.storage.sync.set({ systemVoiceName: systemVoiceSelect.value });
  });

  rateSlider.addEventListener('input', () => {
    const rate = clampRate(rateSlider.value);
    rateLabel.textContent = rate.toFixed(1);
    settings.rate = rate;
    chrome.storage.sync.set({ rate });
  });

  preloadToggle.addEventListener('change', () => {
    settings.preload = preloadToggle.checked;
    chrome.storage.sync.set({ preload: preloadToggle.checked });
    renderSettingHints();
    if (preloadToggle.checked) warmUp();
  });

  normalizeSpeechToggle.addEventListener('change', () => {
    settings.normalizeSpeech = normalizeSpeechToggle.checked;
    chrome.storage.sync.set({ normalizeSpeech: normalizeSpeechToggle.checked });
    renderSettingHints();
  });

  cleanTextToggle.addEventListener('change', () => {
    settings.cleanText = cleanTextToggle.checked;
    chrome.storage.sync.set({ cleanText: cleanTextToggle.checked });
    renderSettingHints();
  });

  cleanAbbreviationsToggle.addEventListener('change', () => {
    settings.cleanAbbreviations = cleanAbbreviationsToggle.checked;
    chrome.storage.sync.set({ cleanAbbreviations: cleanAbbreviationsToggle.checked });
    renderSettingHints();
  });

  commaPauseSlider.addEventListener('input', () => {
    const commaPauseMs = clampPause(commaPauseSlider.value, 'commaPauseMs');
    commaPauseLabel.textContent = String(commaPauseMs);
    settings.commaPauseMs = commaPauseMs;
    chrome.storage.sync.set({ commaPauseMs });
  });

  sentencePauseSlider.addEventListener('input', () => {
    const sentencePauseMs = clampPause(sentencePauseSlider.value, 'sentencePauseMs');
    sentencePauseLabel.textContent = String(sentencePauseMs);
    settings.sentencePauseMs = sentencePauseMs;
    chrome.storage.sync.set({ sentencePauseMs });
  });

  newlinePauseSlider.addEventListener('input', () => {
    const newlinePauseMs = clampPause(newlinePauseSlider.value, 'newlinePauseMs');
    newlinePauseLabel.textContent = String(newlinePauseMs);
    settings.newlinePauseMs = newlinePauseMs;
    chrome.storage.sync.set({ newlinePauseMs });
  });

  smoothCommaToggle.addEventListener('change', () => {
    settings.smoothComma = smoothCommaToggle.checked;
    chrome.storage.sync.set({ smoothComma: smoothCommaToggle.checked });
    renderSettingHints();
  });

  popupFontSizeSlider.addEventListener('input', () => {
    const popupFontSize = clampPopupFontSize(popupFontSizeSlider.value);
    settings.popupFontSize = popupFontSize;
    applyOptionsAppearance(settings);
    chrome.storage.sync.set({ popupFontSize });
  });

  popupThemeSelect.addEventListener('change', () => {
    const popupTheme = popupThemeOrDefault(popupThemeSelect.value);
    settings.popupTheme = popupTheme;
    applyOptionsAppearance(settings);
    chrome.storage.sync.set({ popupTheme });
  });

  try {
    const colorScheme = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
    colorScheme?.addEventListener?.('change', () => {
      if (popupThemeOrDefault(settings.popupTheme) === 'auto') applyOptionsAppearance(settings);
    });
  } catch {
    // ignore browsers without matchMedia events
  }

  dictionaryMode.addEventListener('change', () => {
    dictionaryWholeWord.disabled = dictionaryMode.value === 'regex';
  });
  dictionarySaveRule.addEventListener('click', () => saveDictionaryRule());
  dictionaryCancelEdit.addEventListener('click', () => {
    resetDictionaryForm();
    setDictionaryStatus('Đã hủy sửa rule.', '');
  });
  dictionaryReset.addEventListener('click', () => resetDictionary());

  exportSettingsButton.addEventListener('click', () => exportSettingsToFile());
  copySettingsButton.addEventListener('click', () => copySettingsToClipboard());
  importSettingsButton.addEventListener('click', () => importSettingsFromText());
  resetSettingsButton.addEventListener('click', () => resetAllSettings());
  importSettingsFile.addEventListener('change', () => {
    const file = importSettingsFile.files && importSettingsFile.files[0];
    importSettingsFromFile(file).finally(() => {
      importSettingsFile.value = '';
    });
  });

  refreshCacheButton.addEventListener('click', () => refreshCacheInfo());
  clearAudioCacheButton.addEventListener('click', () => clearAudioCache());

  try {
    if (typeof speechSynthesis !== 'undefined') {
      speechSynthesis.addEventListener('voiceschanged', () => {
        populateSystemVoices(systemVoiceSelect.value || settings.systemVoiceName);
      });
    }
  } catch {
    // ignore
  }

  await Promise.all([refreshVoices(), refreshStatus()]);
  await refreshCacheInfo();
})();

// Keep the options page in sync when the popup (or another options tab) edits
// settings; this also reflects imported/reset writes from this page.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  if (!SETTINGS_KEYS.some((key) => key in changes)) return;
  loadSettings().catch(() => {});
});

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.target !== TARGET.UI) return;

  if (message.type === 'host') {
    const nextVersion =
      typeof message.hostVersion === 'string' ? message.hostVersion : hostState.hostVersion;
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
    renderHostStatus();
    return;
  }

  if (message.type === 'voices') {
    refreshVoices();
    return;
  }

  if (message.type === 'engine') {
    if (message.engine === 'system' && message.reason === 'native-unavailable') {
      hostState = { ...hostState, available: false, state: 'unavailable' };
      renderHostStatus();
    }
  }
});
