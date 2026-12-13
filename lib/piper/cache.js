// Persistent storage for the neural voice files.
//
// Models are large (28-63 MB) and must only ever be downloaded once, so they are
// written to the Origin Private File System. OPFS is available in the offscreen
// document and in module workers; it survives browser restarts and is not
// exposed to web pages.

const ROOT_DIR = 'read-aloud';
const VOICE_DIR = 'piper-voices';

async function storageRoot(create) {
  const storage = navigator.storage;
  if (!storage?.getDirectory) {
    throw new Error('Trình duyệt không hỗ trợ OPFS (cần Chrome 102+).');
  }
  const root = await storage.getDirectory();
  return root.getDirectoryHandle(ROOT_DIR, { create });
}

async function voicesDir(create) {
  const root = await storageRoot(create);
  return root.getDirectoryHandle(VOICE_DIR, { create });
}

/** `ext` is '' for the .onnx model or '.json' for the voice config. */
export function fileName(voiceId, ext = '') {
  return `${voiceId}.onnx${ext}`;
}

export async function readVoiceFile(voiceId, ext = '') {
  try {
    const dir = await voicesDir(false);
    const handle = await dir.getFileHandle(fileName(voiceId, ext));
    return await handle.getFile();
  } catch {
    return null;
  }
}

/** True only when both the model and its config are present. */
export async function hasVoice(voiceId) {
  const [model, config] = await Promise.all([
    readVoiceFile(voiceId, ''),
    readVoiceFile(voiceId, '.json'),
  ]);
  return Boolean(model && config);
}

/** Only voices with BOTH files count, so the popup and the engine agree. */
export async function listStored() {
  try {
    const dir = await voicesDir(true);
    const stored = [];
    for await (const name of dir.keys()) {
      if (!name.endsWith('.onnx')) continue;
      const voiceId = name.slice(0, -'.onnx'.length);
      if (await hasVoice(voiceId)) stored.push(voiceId);
    }
    return stored;
  } catch {
    return [];
  }
}

/**
 * Stream a response body into OPFS, reporting progress as it goes.
 * `options.stallMs` aborts when no bytes arrive for that long instead of
 * hanging the initialisation forever (a dead CDN connection).
 * `options.signal` aborts the transfer on dispose()/model removal: without it a
 * write still in flight would recreate the file after removeVoice() deleted it.
 */
export async function writeStream(voiceId, ext, body, onProgress, total, options = {}) {
  const stallMs = Number(options.stallMs) || 0;
  const signal = options.signal || null;
  const dir = await voicesDir(true);
  const handle = await dir.getFileHandle(fileName(voiceId, ext), { create: true });
  const writable = await handle.createWritable();
  const reader = body.getReader();
  let loaded = 0;

  const abortError = () => {
    const error = new Error('Đã huỷ tải model');
    error.code = 'ENGINE_DISPOSED';
    return error;
  };

  // One chunk, bounded by the stall timeout (no bytes for too long) and by the
  // init signal (model removed / engine disposed during the transfer).
  const nextChunk = () => {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      let timer = 0;
      // Hoisted declarations: the two cleanup paths reference each other.
      function settle() {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
      }
      function onAbort() {
        settle();
        reject(abortError());
      }
      if (stallMs) {
        timer = setTimeout(() => {
          settle();
          const error = new Error('Tải model bị treo: không nhận được dữ liệu');
          error.code = 'DOWNLOAD_STALLED';
          reject(error);
        }, stallMs);
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      reader.read().then(
        (value) => {
          settle();
          resolve(value);
        },
        (error) => {
          settle();
          reject(error);
        },
      );
    });
  };

  try {
    for (;;) {
      const { done, value } = await nextChunk();
      // Bytes may have been read just as the abort fired.
      if (signal?.aborted) throw abortError();
      if (done) break;
      await writable.write(value);
      loaded += value?.length || 0;
      onProgress?.({ loaded, total });
    }
    await writable.close();
  } catch (error) {
    // Stop pulling bytes: the fetch body is not tied to the init signal.
    try {
      reader.cancel().catch(() => {});
    } catch {
      // stream already errored or closed
    }
    try {
      await writable.abort();
    } catch {
      // ignore
    }
    // Never leave a half-written file behind: it would look "partially cached"
    // to the next init, and could resurrect a model the user just removed.
    await removeVoiceFile(voiceId, ext).catch(() => {});
    throw error;
  }
}

/** Delete one file of a voice ('' = model, '.json' = config). */
export async function removeVoiceFile(voiceId, ext = '') {
  let dir;
  try {
    dir = await voicesDir(false);
  } catch {
    return;
  }
  try {
    await dir.removeEntry(fileName(voiceId, ext));
  } catch {
    // not present
  }
}

export async function removeVoice(voiceId) {
  for (const ext of ['', '.json']) {
    await removeVoiceFile(voiceId, ext);
  }
}
