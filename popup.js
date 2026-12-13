import { DEFAULTS, MSG, PIPER_VOICES, TARGET, formatBytes, voiceOrDefault } from './lib/constants.js';

const $ = (id) => document.getElementById(id);

const enableToggle = $('enableToggle');
const engineSelect = $('engineSelect');
const engineHint = $('engineHint');
const voiceSelect = $('voiceSelect');
const voiceStatus = $('voiceStatus');
const voiceDot = $('voiceDot');
const voiceBar = $('voiceBar');
const voiceNote = $('voiceNote');
const downloadBtn = $('downloadBtn');
const removeBtn = $('removeBtn');
const systemVoiceSelect = $('systemVoiceSelect');
const rateSlider = $('rate');
const rateLabel = $('val');
const runtimeInfo = $('runtimeInfo');
const docsLink = $('docsLink');

let status = null;
let busy = false;

const send = (payload) => chrome.runtime.sendMessage({ target: TARGET.BACKGROUND, ...payload });

const ENGINE_HINTS = {
  auto: 'Nạp sẵn khi mở trình duyệt, khi đổi giọng/chế độ và khi bạn bôi đen văn bản. Chrome đóng audio host sau ~30 giây im lặng nên model bị gỡ khỏi RAM (vẫn nằm trong OPFS): click đầu tiên sau đó có thể đọc ngay bằng giọng hệ điều hành trong lúc Piper nạp lại (~1,5 giây), click sau dùng Piper.',
  neural: 'Luôn dùng Piper. Nếu engine chưa nạp sẵn, click sẽ chờ nạp: ~1,5 giây sau khi bị Chrome đóng, lâu hơn ở lần tải model đầu tiên (63 MB).',
  system: 'Không dùng model. Đọc ngay bằng giọng có sẵn trên máy; chất lượng phụ thuộc giọng đã cài.',
};

function currentVoiceId() {
  return voiceOrDefault(voiceSelect.value);
}

function renderStatus() {
  const voiceId = currentVoiceId();
  const voice = PIPER_VOICES[voiceId];
  const stored = Boolean(status?.stored?.includes(voiceId));
  const loadingThis = status?.state === 'loading' && status?.voiceId === voiceId;
  const readyThis = status?.state === 'ready' && status?.voiceId === voiceId;
  const errorThis = status?.state === 'error' && status?.voiceId === voiceId;

  voiceNote.textContent = voice?.note || '';
  voiceBar.style.display = 'none';
  voiceDot.className = 'dot';

  if (loadingThis) {
    voiceDot.classList.add('busy');
    const progress = status?.progress;
    const percent = progress?.total ? Math.min(100, Math.round((progress.loaded / progress.total) * 100)) : null;
    const phaseLabel = status.phase === 'download' ? 'Đang tải model' : status.phase === 'warmup' ? 'Đang khởi động' : 'Đang nạp';
    voiceStatus.textContent = percent === null ? `${phaseLabel}…` : `${phaseLabel}… ${percent}%`;
    if (percent !== null) {
      voiceBar.style.display = 'block';
      voiceBar.firstElementChild.style.width = `${percent}%`;
    }
  } else if (readyThis) {
    voiceDot.classList.add('ready');
    voiceStatus.textContent = 'Sẵn sàng - đọc ngay';
  } else if (errorThis) {
    voiceDot.classList.add('error');
    voiceStatus.textContent = status.error || 'Nạp giọng thất bại';
  } else if (stored) {
    voiceDot.classList.add('ready');
    voiceStatus.textContent = 'Đã tải - dùng ở lần đọc tới';
  } else if (!status) {
    // The status query failed (no offscreen host yet); do not claim the voice
    // is missing when we simply do not know.
    voiceStatus.textContent = 'Chưa rõ trạng thái - mở lại popup';
  } else {
    voiceStatus.textContent = `Chưa tải (${formatBytes(voice?.bytes)})`;
  }

  const downloading = busy || loadingThis;
  downloadBtn.disabled = downloading || stored;
  downloadBtn.textContent = stored ? 'Đã tải' : downloading ? 'Đang tải…' : 'Tải giọng';
  removeBtn.disabled = !stored || downloading;

  if (status?.runtime) {
    const mode = status.runtime.crossOriginIsolated ? 'WASM đa luồng' : 'WASM 1 luồng';
    runtimeInfo.textContent = `${status.runtime.threads} thread • ${mode}`;
  } else {
    runtimeInfo.textContent = '—';
  }
}

async function refreshStatus() {
  try {
    const response = await send({ type: MSG.STATUS });
    // A failed query must not masquerade as "model not downloaded".
    status = response && response.ok === false ? null : response;
  } catch {
    status = null;
  }
  renderStatus();
}

function populateVoices(selected) {
  voiceSelect.innerHTML = '';
  for (const [id, voice] of Object.entries(PIPER_VOICES)) {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = `${voice.short} • ${formatBytes(voice.bytes)}`;
    voiceSelect.appendChild(option);
  }
  voiceSelect.value = voiceOrDefault(selected);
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

function updateEngineHint() {
  engineHint.textContent = ENGINE_HINTS[engineSelect.value] || '';
}

function warmUp() {
  // Warming only makes sense for the neural engine: with "Giọng hệ điều hành"
  // it would load a model that is never played.
  if (engineSelect.value === 'system') return;
  send({ type: MSG.WARM }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

(async function init() {
  const settings = await chrome.storage.sync.get(DEFAULTS);

  enableToggle.checked = settings.isEnabled;
  engineSelect.value = ['auto', 'neural', 'system'].includes(settings.engine) ? settings.engine : DEFAULTS.engine;
  rateSlider.value = settings.rate;
  rateLabel.textContent = Number(settings.rate).toFixed(1);

  populateVoices(settings.voiceId);
  populateSystemVoices(settings.systemVoiceName);
  updateEngineHint();

  await refreshStatus();
  warmUp();
})();

enableToggle.addEventListener('change', () => {
  chrome.storage.sync.set({ isEnabled: enableToggle.checked });
});

engineSelect.addEventListener('change', () => {
  chrome.storage.sync.set({ engine: engineSelect.value });
  updateEngineHint();
  warmUp();
});

voiceSelect.addEventListener('change', () => {
  chrome.storage.sync.set({ voiceId: voiceSelect.value });
  renderStatus();
  warmUp();
  refreshStatus();
});

systemVoiceSelect.addEventListener('change', () => {
  chrome.storage.sync.set({ systemVoiceName: systemVoiceSelect.value });
});

rateSlider.addEventListener('input', () => {
  const rate = Number(rateSlider.value);
  rateLabel.textContent = rate.toFixed(1);
  chrome.storage.sync.set({ rate });
});

downloadBtn.addEventListener('click', async () => {
  busy = true;
  renderStatus();
  try {
    const response = await send({ type: MSG.MODEL_DOWNLOAD, voiceId: currentVoiceId() });
    if (response && response.ok === false) {
      voiceStatus.textContent = response.error || 'Không tải được model';
    }
  } catch (error) {
    voiceStatus.textContent = String(error?.message || error);
  } finally {
    busy = false;
    await refreshStatus();
  }
});

removeBtn.addEventListener('click', async () => {
  busy = true;
  renderStatus();
  try {
    await send({ type: MSG.MODEL_REMOVE, voiceId: currentVoiceId() });
  } finally {
    busy = false;
    await refreshStatus();
  }
});

docsLink.addEventListener('click', (event) => {
  event.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL('docs/why-piper.html') });
});

try {
  speechSynthesis.addEventListener('voiceschanged', () => {
    populateSystemVoices(systemVoiceSelect.value);
  });
} catch {
  // ignore
}

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.target !== TARGET.UI) return;

  if (message.type === 'status') {
    status = {
      ...(status || {}),
      state: message.state,
      voiceId: message.voiceId,
      phase: message.phase,
      progress: message.progress,
      // A status event may omit `error`; dropping it would blank the card while
      // the engine is still failed.
      error: message.error ?? status?.error,
    };
    renderStatus();
    return;
  }

  if (message.type === 'ready') {
    status = { ...(status || {}), state: 'ready', voiceId: message.voiceId, phase: null, progress: null };
    renderStatus();
    return;
  }

  if (message.type === 'error') {
    // Playback errors carry no voiceId and belong to the page, not to the model
    // card; only paint the card for the selected voice.
    if (!message.voiceId || message.voiceId !== currentVoiceId()) return;
    voiceStatus.textContent = message.message || 'Lỗi khi nạp giọng';
    voiceDot.className = 'dot error';
    return;
  }
});
