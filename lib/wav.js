// WAV helpers for audio export (TEXT2SPEAK-19).
//
// Pure ES module shared by the service worker and the tests: no Node Buffer,
// no fs, no DOM, no logging. It parses the host's WAV frames (48 kHz / 16-bit /
// mono PCM_16, each with its own 44-byte RIFF header), strips every per-frame
// header, concatenates the exact PCM sample bytes in order (so pauses baked
// into PCM by the host are preserved byte-for-byte) and writes one canonical
// WAV file header over the merged PCM.
//
// Format details: RIFF little-endian, PCM format tag 1, canonical 44-byte
// header (RIFF/WAVE/fmt /data). Inputs are never mutated. Error messages never
// contain user text.

export const WAV_SAMPLE_RATE = 48000;
export const WAV_CHANNELS = 1;
export const WAV_BITS_PER_SAMPLE = 16;
export const WAV_HEADER_BYTES = 44;
export const WAV_MIME = 'audio/wav';

const PCM_FORMAT = 1;
const ALLOWED_BITS = new Set([8, 16, 24, 32]);
// Largest RIFF payload: the 32-bit chunk size covers "WAVE" + subchunks, i.e.
// dataByteLength + 36.
const MAX_DATA_BYTES = 0xffffffff - 36;
// 0x6000 is a multiple of 3, so every base64 chunk encodes without padding.
const BASE64_CHUNK_BYTES = 0x6000;

function toBytes(input, label = 'WAV data') {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError(`${label} must be a Uint8Array or ArrayBuffer`);
}

function readAscii(bytes, offset, length) {
  let out = '';
  for (let index = 0; index < length; index += 1) {
    out += String.fromCharCode(bytes[offset + index]);
  }
  return out;
}

function readU32(bytes, offset) {
  return (
    (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
  );
}

function readU16(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function writeAscii(bytes, offset, text) {
  for (let index = 0; index < text.length; index += 1) {
    bytes[offset + index] = text.charCodeAt(index);
  }
}

function writeU32(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

function writeU16(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
}

function normaliseHeaderOptions(options = {}) {
  const source = options && typeof options === 'object' ? options : {};
  const sampleRate = source.sampleRate === undefined ? WAV_SAMPLE_RATE : source.sampleRate;
  const channels = source.channels === undefined ? WAV_CHANNELS : source.channels;
  const bitsPerSample = source.bitsPerSample === undefined ? WAV_BITS_PER_SAMPLE : source.bitsPerSample;

  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new Error('Invalid WAV sampleRate: expected a positive integer');
  }
  if (!Number.isInteger(channels) || channels <= 0) {
    throw new Error('Invalid WAV channels: expected a positive integer');
  }
  if (!ALLOWED_BITS.has(bitsPerSample)) {
    throw new Error(`Invalid WAV bitsPerSample: expected one of 8, 16, 24, 32 (got ${String(bitsPerSample)})`);
  }
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  if (!Number.isFinite(byteRate) || byteRate > 0xffffffff) {
    throw new Error('Invalid WAV byteRate: value does not fit in 32 bits');
  }
  return { sampleRate, channels, bitsPerSample, bytesPerSample, blockAlign, byteRate };
}

/**
 * Parse a WAV file. Returns the parsed format plus the exact data-chunk bytes
 * (`pcm`) in file order, without copying beyond the chunk walk. Unknown chunks
 * are skipped (odd-sized chunks carry one pad byte).
 */
export function parseWav(input) {
  const bytes = toBytes(input);
  if (bytes.length < 12) {
    throw new Error(`Invalid WAV: file too short (${bytes.length} bytes, need at least 12)`);
  }
  if (readAscii(bytes, 0, 4) !== 'RIFF') throw new Error('Invalid WAV: missing RIFF header');
  if (readAscii(bytes, 8, 4) !== 'WAVE') throw new Error('Invalid WAV: missing WAVE form type');

  let fmt = null;
  let dataOffset = -1;
  let dataLength = -1;

  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkId = readAscii(bytes, offset, 4);
    const chunkSize = readU32(bytes, offset + 4);
    const payloadStart = offset + 8;
    if (payloadStart + chunkSize > bytes.length) {
      throw new Error(`Invalid WAV: truncated "${chunkId}" chunk (declared ${chunkSize} bytes)`);
    }

    if (chunkId === 'fmt ') {
      if (chunkSize < 16) {
        throw new Error(`Invalid WAV: fmt chunk too small (${chunkSize} bytes, need at least 16)`);
      }
      const audioFormat = readU16(bytes, payloadStart);
      if (audioFormat !== PCM_FORMAT) {
        throw new Error(`Invalid WAV: unsupported audioFormat ${audioFormat} (only PCM format 1 is supported)`);
      }
      const channels = readU16(bytes, payloadStart + 2);
      const sampleRate = readU32(bytes, payloadStart + 4);
      const byteRate = readU32(bytes, payloadStart + 8);
      const blockAlign = readU16(bytes, payloadStart + 12);
      const bitsPerSample = readU16(bytes, payloadStart + 14);
      if (channels <= 0) throw new Error('Invalid WAV: fmt chunk has zero channels');
      if (sampleRate <= 0) throw new Error('Invalid WAV: fmt chunk has zero sampleRate');
      if (blockAlign <= 0) throw new Error('Invalid WAV: fmt chunk has zero blockAlign');
      if (bitsPerSample <= 0) throw new Error('Invalid WAV: fmt chunk has zero bitsPerSample');
      if (byteRate <= 0) throw new Error('Invalid WAV: fmt chunk has zero byteRate');
      fmt = { audioFormat, channels, sampleRate, byteRate, blockAlign, bitsPerSample };
    } else if (chunkId === 'data') {
      dataOffset = payloadStart;
      dataLength = chunkSize;
    }

    const next = payloadStart + chunkSize + (chunkSize & 1);
    if (next <= offset) break; // defensive: never loop on a malformed size
    offset = next;
  }

  if (!fmt) throw new Error('Invalid WAV: missing fmt chunk');
  if (dataOffset < 0) throw new Error('Invalid WAV: missing data chunk');

  const pcm = bytes.subarray(dataOffset, dataOffset + dataLength);
  const frameCount = dataLength / fmt.blockAlign;
  const durationMs = (frameCount / fmt.sampleRate) * 1000;

  return {
    audioFormat: fmt.audioFormat,
    channels: fmt.channels,
    sampleRate: fmt.sampleRate,
    bitsPerSample: fmt.bitsPerSample,
    blockAlign: fmt.blockAlign,
    byteRate: fmt.byteRate,
    dataOffset,
    dataLength,
    pcm,
    durationMs,
  };
}

/**
 * Parse a WAV frame and return its PCM data bytes, validating the expected
 * format (defaults 48 kHz / mono / 16-bit PCM). Throws when the frame does not
 * match or its PCM is not sample-aligned.
 */
export function extractPcmFromWav(wavBytes, expected = {}) {
  const want = {
    sampleRate: WAV_SAMPLE_RATE,
    channels: WAV_CHANNELS,
    bitsPerSample: WAV_BITS_PER_SAMPLE,
    ...(expected && typeof expected === 'object' ? expected : {}),
  };
  const parsed = parseWav(wavBytes);
  if (parsed.audioFormat !== PCM_FORMAT) {
    throw new Error(`Unsupported WAV audio format: expected PCM (1), got ${parsed.audioFormat}`);
  }
  if (want.sampleRate !== undefined && parsed.sampleRate !== want.sampleRate) {
    throw new Error(`Unexpected WAV sample rate: expected ${want.sampleRate}, got ${parsed.sampleRate}`);
  }
  if (want.channels !== undefined && parsed.channels !== want.channels) {
    throw new Error(`Unexpected WAV channels: expected ${want.channels}, got ${parsed.channels}`);
  }
  if (want.bitsPerSample !== undefined && parsed.bitsPerSample !== want.bitsPerSample) {
    throw new Error(`Unexpected WAV bits per sample: expected ${want.bitsPerSample}, got ${parsed.bitsPerSample}`);
  }
  if (parsed.blockAlign <= 0 || parsed.dataLength % parsed.blockAlign !== 0) {
    throw new Error(
      `Invalid WAV PCM data: ${parsed.dataLength} bytes is not aligned to blockAlign ${parsed.blockAlign}`,
    );
  }
  return parsed.pcm;
}

/** Build the canonical 44-byte RIFF/WAVE/fmt /data header for `dataByteLength` PCM bytes. */
export function buildWavHeader(dataByteLength, options = {}) {
  if (!Number.isInteger(dataByteLength) || dataByteLength < 0) {
    throw new Error(`Invalid WAV data length: expected a non-negative integer (got ${String(dataByteLength)})`);
  }
  if (dataByteLength > MAX_DATA_BYTES) {
    throw new Error(`Invalid WAV data length: ${dataByteLength} bytes exceeds the RIFF 32-bit limit`);
  }
  const { sampleRate, channels, bitsPerSample, blockAlign, byteRate } = normaliseHeaderOptions(options);
  if (dataByteLength % blockAlign !== 0) {
    throw new Error(
      `Invalid WAV data length: ${dataByteLength} bytes is not aligned to blockAlign ${blockAlign}`,
    );
  }

  const header = new Uint8Array(WAV_HEADER_BYTES);
  writeAscii(header, 0, 'RIFF');
  writeU32(header, 4, 36 + dataByteLength);
  writeAscii(header, 8, 'WAVE');
  writeAscii(header, 12, 'fmt ');
  writeU32(header, 16, 16);
  writeU16(header, 20, PCM_FORMAT);
  writeU16(header, 22, channels);
  writeU32(header, 24, sampleRate);
  writeU32(header, 28, byteRate);
  writeU16(header, 32, blockAlign);
  writeU16(header, 34, bitsPerSample);
  writeAscii(header, 36, 'data');
  writeU32(header, 40, dataByteLength);
  return header;
}

function normaliseChunks(chunks) {
  if (chunks instanceof Uint8Array || chunks instanceof ArrayBuffer || ArrayBuffer.isView(chunks)) {
    return [toBytes(chunks, 'WAV chunk')];
  }
  if (!chunks || typeof chunks[Symbol.iterator] !== 'function') {
    throw new TypeError('WAV chunks must be a Uint8Array or an iterable of Uint8Array');
  }
  return Array.from(chunks, (chunk) => toBytes(chunk, 'WAV chunk'));
}

/**
 * Concatenate PCM chunks in order and prepend one canonical WAV header. The
 * total byte length must be sample-aligned for the selected format.
 */
export function buildWav(chunks, options = {}) {
  const parts = normaliseChunks(chunks);
  let total = 0;
  for (const part of parts) total += part.length;

  const header = buildWavHeader(total, options);
  const output = new Uint8Array(WAV_HEADER_BYTES + total);
  output.set(header, 0);
  let offset = WAV_HEADER_BYTES;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

/**
 * Merge host WAV frames (each a complete WAV file) into one WAV: every frame
 * header is stripped, its PCM bytes are concatenated in iteration order so
 * sample alignment and host-baked pauses are preserved exactly.
 */
export function mergeWavFrames(frames, options = {}) {
  if (!frames || typeof frames[Symbol.iterator] !== 'function') {
    throw new TypeError('WAV frames must be an iterable of WAV files');
  }
  const source = options && typeof options === 'object' ? options : {};
  const expected = {
    sampleRate: source.sampleRate === undefined ? WAV_SAMPLE_RATE : source.sampleRate,
    channels: source.channels === undefined ? WAV_CHANNELS : source.channels,
    bitsPerSample: source.bitsPerSample === undefined ? WAV_BITS_PER_SAMPLE : source.bitsPerSample,
  };
  const pcmChunks = [];
  for (const frame of frames) {
    pcmChunks.push(extractPcmFromWav(frame, expected));
  }
  return buildWav(pcmChunks, source);
}

/** Base64-encode bytes in chunks (safe for multi-megabyte WAV files, no spread). */
export function bytesToBase64(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('bytesToBase64 requires a Uint8Array');
  }
  const encoder = globalThis.btoa;
  if (typeof encoder !== 'function') {
    throw new Error('Base64 encoding is unavailable in this environment');
  }
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, Math.min(offset + BASE64_CHUNK_BYTES, bytes.length));
    binary += String.fromCharCode.apply(null, slice);
  }
  return encoder(binary);
}

/** Decode a base64 string into a fresh Uint8Array. */
export function base64ToBytes(base64) {
  if (typeof base64 !== 'string') {
    throw new TypeError('base64ToBytes requires a string');
  }
  const decoder = globalThis.atob;
  if (typeof decoder !== 'function') {
    throw new Error('Base64 decoding is unavailable in this environment');
  }
  let binary;
  try {
    binary = decoder(base64.replace(/\s+/g, ''));
  } catch {
    throw new Error('Invalid base64 data');
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** Safe ASCII download name from UTC time: `read-aloud-YYYYMMDD-HHMMSS.wav` (never user text). */
export function wavFilename(date = new Date()) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new TypeError('wavFilename requires a valid Date');
  }
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  const stamp = [
    pad(date.getUTCFullYear(), 4),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    '-',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join('');
  return `read-aloud-${stamp}.wav`;
}
