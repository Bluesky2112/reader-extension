// On-device neural TTS: Piper (VITS) running on ONNX Runtime Web (WASM) with
// the espeak-ng phonemiser compiled to WebAssembly.
//
// Everything that executes here is bundled with the extension (`vendor/`), so
// MV3's "no remote code" rule is respected. Only model *data* is fetched, once,
// and then kept in OPFS.

import * as ort from '../../vendor/ort/ort.wasm.min.mjs';
import { createPiperPhonemize } from '../../vendor/piper/piper_phonemize.js';
import {
  DOWNLOAD_HEADERS_MS,
  DOWNLOAD_STALL_MS,
  HF_MIRRORS,
  PIPER_VOICES,
  SESSION_TIMEOUT_MS,
  voiceOrDefault,
} from '../constants.js';
import { readVoiceFile, removeVoiceFile, writeStream } from './cache.js';
import { phonemesToIds } from './phonemes.js';

const ORT_DIR = new URL('../../vendor/ort/', import.meta.url).href;
const PIPER_WASM = new URL('../../vendor/piper/piper_phonemize.wasm', import.meta.url).href;
const PIPER_DATA = new URL('../../vendor/piper/piper_phonemize.data', import.meta.url).href;

const PHONEMIZE_TIMEOUT_MS = 30_000;
// Session creation is the one long phase with no other message on the wire, so
// it re-announces itself while it runs (see init()). Deliberately NOT a heartbeat
// for the whole init: a blind one would make the page's watchdog useless.
const SESSION_HEARTBEAT_MS = 5_000;

let ortConfigured = false;

function configureOrt() {
  if (ortConfigured) return;
  const isolated = typeof self !== 'undefined' && self.crossOriginIsolated === true;
  const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 2;

  ort.env.wasm.wasmPaths = ORT_DIR;
  // We already run inside a dedicated worker; ORT's own proxy worker would add
  // another hop without a benefit.
  ort.env.wasm.proxy = false;
  // SharedArrayBuffer is only available on a cross-origin isolated page. Without
  // it ORT must fall back to a single thread.
  ort.env.wasm.numThreads = isolated ? Math.max(1, Math.min(4, Math.ceil(cores / 2))) : 1;
  ort.env.logLevel = 'error';
  ortConfigured = true;
}

/**
 * The two files a Piper voice is made of: `<path>` (the VITS model) and
 * `<path>.json` (its config). `voice.path` already ends in `.onnx`, so nothing
 * here may append that suffix again (a doubled suffix is a guaranteed 404).
 */
export function voiceUrls(voice, base = HF_MIRRORS[0]) {
  assertVoicePath(voice);
  const model = `${base}/${voice.path}`;
  return { model, config: `${model}.json` };
}

function assertVoicePath(voice) {
  if (typeof voice?.path !== 'string' || !voice.path.endsWith('.onnx')) {
    throw new Error(`Cấu hình giọng không hợp lệ: ${voice?.path ?? '(thiếu path)'} (phải kết thúc bằng .onnx)`);
  }
  return voice;
}

/**
 * Resolve `promise`, or reject after `ms`. `onLate` receives a value that
 * resolves after the timeout so the caller can free it.
 */
function withDeadline(promise, ms, message, onLate) {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      const error = new Error(message);
      error.code = 'TIMEOUT';
      reject(error);
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        if (timedOut) {
          onLate?.(value);
          return;
        }
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        if (timedOut) return;
        reject(error);
      },
    );
  });
}

/**
 * fetch() bounded by a headers deadline, and aborted when the init is disposed.
 * The rejection distinguishes our timeout from a disposal.
 */
async function fetchWithDeadline(url, signal, ms, timeoutMessage) {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', forwardAbort, { once: true });
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);

  try {
    return await fetch(url, { cache: 'no-store', signal: controller.signal });
  } catch (error) {
    if (error?.name === 'AbortError') {
      const wrapped = new Error(timedOut ? timeoutMessage : 'Đã huỷ tải model');
      wrapped.code = timedOut ? 'TIMEOUT' : 'ENGINE_DISPOSED';
      throw wrapped;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', forwardAbort);
  }
}

export function runtimeInfo() {
  const isolated = typeof self !== 'undefined' && self.crossOriginIsolated === true;
  const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 1;
  return {
    crossOriginIsolated: isolated,
    hardwareConcurrency: cores,
    threads: isolated ? Math.max(1, Math.min(4, Math.ceil(cores / 2))) : 1,
  };
}

export class PiperEngine {
  /**
   * @param {string} voiceId key of PIPER_VOICES
   * @param {{ onStatus?: (status: object) => void }} [options]
   */
  constructor(voiceId, options = {}) {
    this.voiceId = voiceOrDefault(voiceId);
    this._onStatus = options.onStatus || (() => {});

    this._config = null;
    this._session = null;
    this._ready = false;
    this._assets = null;
    // Set by dispose(); every await in init() re-checks it so a model removal
    // cannot resurrect a disposed engine (or leak its ORT session).
    this._disposed = false;
    this._abort = null;
    // The espeak-ng module loads 18 MB of dictionaries into its heap, so it is
    // created once and reused for every sentence (a fresh module per sentence
    // would copy the whole data file each time).
    this._phonemizer = null;
    this._phonemizerPromise = null;
    this._printHandler = null;
    this._phonemizeQueue = Promise.resolve();
  }

  get ready() {
    return this._ready;
  }

  _status(state, extra = {}) {
    this._onStatus({ voiceId: this.voiceId, state, ...extra });
  }

  /**
   * Load the voice. `download: false` refuses to touch the network and fails
   * with `MODEL_NOT_DOWNLOADED` when the model is not cached yet.
   */
  async init({ download = true } = {}) {
    const voice = PIPER_VOICES[this.voiceId];
    if (!voice) throw new Error(`Giọng không được hỗ trợ: ${this.voiceId}`);
    // Fail loudly on a bad PIPER_VOICES entry instead of fetching 404s.
    assertVoicePath(voice);

    // A fresh controller per init, so dispose() can abort the in-flight fetch.
    this._disposed = false;
    try {
      this._abort?.abort();
    } catch {
      // ignore
    }
    const abort = new AbortController();
    this._abort = abort;

    try {
      this._status('loading', { phase: 'config' });
      const configFile = await this._ensureFile('.json', voice, download, abort.signal);
      this._assertLive();
      this._config = JSON.parse(await configFile.text());
      this._assertLive();

      this._status('loading', { phase: 'model', progress: { loaded: 0, total: voice.bytes } });
      const modelFile = await this._ensureFile('', voice, download, abort.signal);
      this._assertLive();

      this._status('loading', { phase: 'session' });
      // Creating the ORT session can take up to SESSION_TIMEOUT_MS (60 s) with
      // nothing else emitted. Re-announcing the same phase is a *truthful*
      // liveness signal for exactly that window: it stops the moment the session
      // settles, so a genuinely dead worker still trips the page watchdog.
      const sessionPing = setInterval(() => {
        if (!this._disposed) this._status('loading', { phase: 'session' });
      }, SESSION_HEARTBEAT_MS);
      let session;
      try {
        configureOrt();
        const bytes = new Uint8Array(await modelFile.arrayBuffer());
        this._assertLive();

        const creating = ort.InferenceSession.create(bytes, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all',
        });
        session = await withDeadline(
          creating,
          SESSION_TIMEOUT_MS,
          'Tạo phiên ONNX quá thời gian',
          // A late resolve must not leak its WASM heap.
          (late) => {
            try {
              late?.release?.();
            } catch {
              // ignore
            }
          },
        );
      } finally {
        clearInterval(sessionPing);
      }
      this._assertLive();
      this._session = session;

      this._ready = true;
      this._status('ready');
      return this;
    } catch (error) {
      // A session may have been created before the failure surfaced (a later
      // assertion, a cancelled init); never leave its WASM heap allocated.
      this.dispose();
      throw error;
    }
  }

  /** Throws when dispose() ran while an await in init() was pending. */
  _assertLive() {
    if (this._disposed) {
      const error = new Error('Engine đã bị huỷ trong khi nạp');
      error.code = 'ENGINE_DISPOSED';
      throw error;
    }
  }

  /** Synthesise one chunk. Speed 1.0 is the model's natural pace. */
  async synthesize(text, { speed = 1 } = {}) {
    if (!this._ready || !this._session) throw new Error('Engine chưa sẵn sàng');
    const value = String(text ?? '').trim();
    if (!value) return null;

    const phonemes = await this._phonemize(value);
    const phonemeIds = phonemesToIds(phonemes, this._config?.phoneme_id_map);
    if (!phonemeIds.length) throw new Error('Không tạo được âm vị cho đoạn văn bản');

    const inference = this._config.inference || {};
    const lengthScale = Number(inference.length_scale) || 1;
    const scales = new Float32Array([
      Number(inference.noise_scale) || 0.667,
      lengthScale / Math.max(0.1, Number(speed) || 1),
      Number(inference.noise_w) || 0.8,
    ]);

    const feeds = {
      input: new ort.Tensor('int64', toBigInt64(phonemeIds), [1, phonemeIds.length]),
      input_lengths: new ort.Tensor('int64', toBigInt64([phonemeIds.length]), [1]),
      scales: new ort.Tensor('float32', scales, [3]),
    };

    // Multi-speaker voices expose a speaker map and need an explicit speaker.
    if (Object.keys(this._config.speaker_id_map || {}).length > 0) {
      feeds.sid = new ort.Tensor('int64', toBigInt64([0]), [1]);
    }

    const output = await this._session.run(feeds);
    const pcm = output.output?.data ?? output[Object.keys(output)[0]]?.data;
    if (!pcm) throw new Error('Mô hình không trả về âm thanh');

    return {
      pcm,
      sampleRate: Number(this._config.audio?.sample_rate) || PIPER_VOICES[this.voiceId].sampleRate,
    };
  }

  /** Short synthesis that forces wasm/kernels to be compiled before a real click. */
  async warmup() {
    if (!this._ready) return;
    try {
      await this.synthesize('Xin chào.', { speed: 1 });
    } catch (error) {
      console.warn('[piper] warmup failed', error);
    }
  }

  /** Release the ORT session and abort an in-flight init. Idempotent. */
  dispose() {
    this._disposed = true;
    try {
      this._abort?.abort();
    } catch {
      // ignore
    }
    this._abort = null;
    try {
      this._session?.release?.();
    } catch {
      // ignore
    }
    this._session = null;
    this._config = null;
    this._ready = false;
  }

  /** Drop the espeak-ng reference so the module can be collected (voice removal). */
  disposePhonemizer() {
    this._phonemizer = null;
    this._phonemizerPromise = null;
    this._printHandler = null;
    this._assets = null;
    this._phonemizeQueue = Promise.resolve();
  }

  async _ensureFile(ext, voice, download, signal) {
    const cached = await readVoiceFile(this.voiceId, ext);
    // A worker killed mid-write (failEngine respawns it) can leave a truncated
    // model in OPFS. Trusting it would fail at session creation on every attempt,
    // so drop it here and take the normal path below (download, or fail loudly).
    if (cached && ext === '' && voice.bytes > 0 && cached.size > 0 && cached.size !== voice.bytes) {
      await removeVoiceFile(this.voiceId, ext).catch(() => {});
    } else if (cached) {
      return cached;
    }
    if (!download) {
      const error = new Error('MODEL_NOT_DOWNLOADED');
      error.code = 'MODEL_NOT_DOWNLOADED';
      throw error;
    }
    return this._download(ext, voice, signal);
  }

  async _download(ext, voice, signal) {
    // `ext` is '' for the model and '.json' for the config (see cache.fileName).
    const key = ext === '' ? 'model' : 'config';
    const url = voiceUrls(voice)[key];
    this._status('loading', { phase: 'download', progress: { loaded: 0, total: 0 } });

    try {
      const response = await fetchWithDeadline(url, signal, DOWNLOAD_HEADERS_MS, `Không nhận được phản hồi khi tải ${url}`);
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status} khi tải ${url}`);
      }

      const headerTotal = Number(response.headers.get('content-length')) || 0;
      // The shipped size is part of the voice definition: a mismatch means this is
      // not the artifact we expect (a different mirror, an HTML error page).
      if (ext === '' && headerTotal && voice.bytes && headerTotal !== voice.bytes) {
        throw new Error(`Model tải về sai kích thước (${headerTotal} ≠ ${voice.bytes} byte)`);
      }
      const total = headerTotal || (ext === '' ? voice.bytes : 0);

      await writeStream(this.voiceId, ext, response.body, (progress) => {
        this._status('loading', { phase: 'download', progress: { ...progress, total: progress.total || total } });
      }, total, { stallMs: DOWNLOAD_STALL_MS, signal });

      const file = await readVoiceFile(this.voiceId, ext);
      if (!file) throw new Error('Không ghi được tệp giọng vào OPFS');
      if (ext === '' && voice.bytes && file.size && file.size !== voice.bytes) {
        throw new Error(`Tệp model lưu vào OPFS sai kích thước (${file.size} ≠ ${voice.bytes} byte)`);
      }
      return file;
    } catch (error) {
      // Only this file is suspect: removing the sibling would throw away a valid
      // config/model and make the UI disagree with the engine.
      try {
        this._abort?.abort();
      } catch {
        // ignore
      }
      await removeVoiceFile(this.voiceId, ext).catch(() => {});
      if (error?.code) throw error;
      throw new Error(`Không tải được giọng đọc: ${error?.message || error}`);
    }
  }

  /**
   * Text -> phonemes. The espeak-ng module is voice-independent and expensive
   * to create, so it is created lazily once and every call runs through one
   * serial queue (the module's print callback is not re-entrant).
   */
  _phonemize(text) {
    const run = () => this._runPhonemize(text);
    // Keep the queue alive after a failure; each caller gets its own result.
    const result = this._phonemizeQueue.then(run, run);
    this._phonemizeQueue = result.catch(() => {});
    return result;
  }

  async _runPhonemize(text) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Bộ chuyển âm vị quá thời gian')), PHONEMIZE_TIMEOUT_MS);
    });
    let module;
    try {
      module = await Promise.race([this._ensurePhonemizer(), timeout]);
    } finally {
      clearTimeout(timer);
    }

    const phonemes = [];
    let lastError = null;
    this._printHandler = (line) => {
      if (!line || line[0] !== '{') return;
      try {
        const data = JSON.parse(line);
        // piper_phonemize prints one JSON object per sentence.
        if (Array.isArray(data?.phonemes)) phonemes.push(...data.phonemes);
      } catch {
        // not a phoneme payload - ignore
      }
    };

    try {
      // Synchronous: every `print` callback has fired when callMain returns.
      module.callMain([
        '-l',
        this._config?.espeak?.voice || 'vi',
        '--input',
        JSON.stringify([{ text }]),
        '--espeak_data',
        '/espeak-ng-data',
      ]);
    } catch (error) {
      lastError = error;
    } finally {
      this._printHandler = null;
    }

    if (lastError) throw lastError;
    if (!phonemes.length) throw new Error('Không tạo được âm vị cho đoạn văn bản');
    return phonemes;
  }

  _ensurePhonemizer() {
    if (this._phonemizer) return Promise.resolve(this._phonemizer);
    if (this._phonemizerPromise) return this._phonemizerPromise;

    this._phonemizerPromise = this._phonemizerAssets()
      .catch((error) => {
        console.warn('[piper] không nạp trước được tài nguyên âm vị hoá', error);
        return null;
      })
      .then((assets) => {
        const options = {
          print: (line) => this._printHandler?.(line),
          printErr: (line) => {
            // espeak-ng writes harmless warnings to stderr; only log them.
            if (line && !/^\s*$/.test(line)) console.warn('[piper]', line);
          },
          locateFile: (file) => {
            if (file.endsWith('.wasm')) return PIPER_WASM;
            if (file.endsWith('.data')) return PIPER_DATA;
            return file;
          },
        };
        if (assets) {
          options.wasmBinary = assets.wasm;
          options.getPreloadedPackage = () => assets.data;
        }
        return createPiperPhonemize(options);
      })
      .then((module) => {
        this._phonemizer = module;
        return module;
      })
      .catch((error) => {
        this._phonemizerPromise = null;
        throw error;
      });

    return this._phonemizerPromise;
  }

  /** Fetch the phonemiser runtime once; shared by every synthesis call. */
  _phonemizerAssets() {
    if (!this._assets) {
      this._assets = Promise.all([fetch(PIPER_WASM), fetch(PIPER_DATA)]).then(async ([wasm, data]) => {
        if (!wasm.ok || !data.ok) {
          throw new Error(`Không tải được tài nguyên âm vị hoá (${wasm.status}/${data.status})`);
        }
        return { wasm: await wasm.arrayBuffer(), data: await data.arrayBuffer() };
      });
      this._assets.catch(() => {
        this._assets = null;
      });
    }
    return this._assets;
  }
}

function toBigInt64(values) {
  const out = new BigInt64Array(values.length);
  for (let i = 0; i < values.length; i += 1) out[i] = BigInt(values[i]);
  return out;
}
