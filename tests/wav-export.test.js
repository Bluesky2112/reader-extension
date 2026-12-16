// Acceptance checks for TEXT2SPEAK-19: WAV export for a selection or the whole
// page (right-click "Tải audio (.wav)" + popup "Tải WAV trang này").
//
// - lib/wav.js: pure PCM/WAV helper (header, parse, extract, merge, base64,
//   safe UTC filename) executed directly - no mocks.
// - constants / host contract pins (EXPORT_MSG, EXPORT_LIMITS, 48k/16-bit/mono).
// - background.js runtime against a mocked `chrome` API with a fake native port
//   and fake chrome.downloads (fresh module instance per test): export start,
//   ordered frame collection, out-of-order seq, download data URL, host errors,
//   bad frames, supersede/cancel paths, active-playback stop, sender trust.
// - static pins for content.js (plus limitExportText/exportWav evaluated in
//   isolation), popup.html/js, offscreen.js skipNativeStop, manifest and README.
// - privacy: export text is never logged, never in a filename, never in errors.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  CACHE_MSG,
  CONTEXT_MSG,
  DEFAULTS,
  DEFAULT_VOICE_ID,
  ENGINES,
  EXPORT_LIMITS,
  EXPORT_MSG,
  MENU_IDS,
  MSG,
  PAUSE_DEFAULTS,
  PLAYBACK_MSG,
  TARGET,
  clampRate,
  speechOptionsFrom,
  voiceOrDefault,
} from '../lib/constants.js';
import { HOST_NAME, PROTOCOL } from '../lib/native.js';
import { cleanText } from '../lib/clean-text.js';
import { prepareSpeechText } from '../lib/speech-rules.js';
import {
  WAV_BITS_PER_SAMPLE,
  WAV_CHANNELS,
  WAV_HEADER_BYTES,
  WAV_MIME,
  WAV_SAMPLE_RATE,
  base64ToBytes,
  buildWav,
  buildWavHeader,
  bytesToBase64,
  extractPcmFromWav,
  mergeWavFrames,
  parseWav,
  wavFilename,
} from '../lib/wav.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');
const readJson = (...parts) => JSON.parse(read(...parts));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

const ascii = (view, offset, length) => {
  let out = '';
  for (let index = 0; index < length; index += 1) out += String.fromCharCode(view[offset + index]);
  return out;
};

const concatBytes = (...parts) => {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

// ---------------------------------------------------------------------------
// 1. lib/wav.js: format constants and header builder
// ---------------------------------------------------------------------------

test('wav constants: 48 kHz / 16-bit / mono canonical 44-byte PCM WAV (host contract)', () => {
  assert.equal(WAV_SAMPLE_RATE, 48000);
  assert.equal(WAV_CHANNELS, 1);
  assert.equal(WAV_BITS_PER_SAMPLE, 16);
  assert.equal(WAV_HEADER_BYTES, 44);
  assert.equal(WAV_MIME, 'audio/wav');

  // The native host produces the same contract (PCM_16 mono 48 kHz).
  const hostEngine = read('host', 'tts_engine.py');
  const sampleRate = hostEngine.match(/^SAMPLE_RATE\s*=\s*([0-9_]+)\s*$/mu);
  assert.ok(sampleRate, 'host/tts_engine.py must define SAMPLE_RATE');
  assert.equal(Number(sampleRate[1].replace(/[_\s]/gu, '')), WAV_SAMPLE_RATE);
  assert.match(hostEngine, /subtype="PCM_16"/u, 'host must write PCM_16 (16-bit) WAV');
  assert.match(hostEngine, /mono 48 kHz|PCM16 mono|16-bit mono 48 kHz/iu, 'host documents mono PCM16');
});

test('buildWavHeader: canonical 44-byte RIFF/WAVE/fmt /data header with exact fields', () => {
  const header = buildWavHeader(4);
  assert.ok(header instanceof Uint8Array);
  assert.equal(header.length, 44);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);

  assert.equal(ascii(header, 0, 4), 'RIFF');
  assert.equal(view.getUint32(4, true), 36 + 4, 'RIFF chunk size = file size - 8');
  assert.equal(ascii(header, 8, 4), 'WAVE');
  assert.equal(ascii(header, 12, 4), 'fmt ');
  assert.equal(view.getUint32(16, true), 16, 'PCM fmt chunk is 16 bytes');
  assert.equal(view.getUint16(20, true), 1, 'audioFormat = PCM (1)');
  assert.equal(view.getUint16(22, true), 1, 'channels = mono');
  assert.equal(view.getUint32(24, true), 48000, 'sampleRate = 48 kHz');
  assert.equal(view.getUint32(28, true), 96000, 'byteRate = 48000 * 1 * 2');
  assert.equal(view.getUint16(32, true), 2, 'blockAlign = 1 * 2 bytes');
  assert.equal(view.getUint16(34, true), 16, 'bitsPerSample = 16');
  assert.equal(ascii(header, 36, 4), 'data');
  assert.equal(view.getUint32(40, true), 4, 'data chunk size = PCM byte length');

  // Zero-length data is valid (header-only WAV).
  const empty = buildWavHeader(0);
  assert.equal(new DataView(empty.buffer).getUint32(4, true), 36);
  assert.equal(new DataView(empty.buffer).getUint32(40, true), 0);

  // Custom format options stay internally consistent.
  const stereo24 = buildWavHeader(12, { sampleRate: 44100, channels: 2, bitsPerSample: 24 });
  const custom = new DataView(stereo24.buffer);
  assert.equal(custom.getUint16(22, true), 2);
  assert.equal(custom.getUint32(24, true), 44100);
  assert.equal(custom.getUint16(32, true), 6, 'blockAlign = 2 channels * 3 bytes');
  assert.equal(custom.getUint32(28, true), 44100 * 6, 'byteRate = sampleRate * blockAlign');
  assert.equal(custom.getUint16(34, true), 24);

  // Every supported bit depth yields blockAlign = bits / 8 for mono.
  for (const bits of [8, 16, 24, 32]) {
    const headerBits = buildWavHeader(bits / 8, { bitsPerSample: bits });
    const data = new DataView(headerBits.buffer);
    assert.equal(data.getUint16(32, true), bits / 8, `mono blockAlign for ${bits}-bit`);
    assert.equal(data.getUint16(34, true), bits);
    assert.equal(data.getUint32(28, true), 48000 * (bits / 8));
  }
});

test('buildWavHeader rejects unaligned, negative, non-integer and oversized lengths and bad options', () => {
  for (const bad of [-1, -2, 1.5, 3, 5, NaN, Infinity, -Infinity, '4', null, undefined, [], {}]) {
    assert.throws(() => buildWavHeader(bad), /Invalid WAV data length/u, `data length ${String(bad)} must throw`);
  }
  // 3 bytes is not aligned to the 2-byte blockAlign of 16-bit mono.
  assert.throws(() => buildWavHeader(3), /not aligned to blockAlign 2/u);
  assert.throws(() => buildWavHeader(7), /not aligned to blockAlign 2/u);

  // RIFF 32-bit limit: data + 36 bytes of RIFF/WAVE overhead.
  assert.throws(() => buildWavHeader(0xffffffff), /exceeds the RIFF 32-bit limit/u);
  assert.throws(() => buildWavHeader(0xffffffff - 35), /exceeds the RIFF 32-bit limit/u);

  // Custom blockAlign also enforces alignment (stereo 16-bit = 4).
  assert.throws(() => buildWavHeader(2, { channels: 2 }), /not aligned to blockAlign 4/u);
  assert.ok(buildWavHeader(4, { channels: 2 }) instanceof Uint8Array);

  // Invalid options.
  for (const options of [
    { sampleRate: 0 },
    { sampleRate: -1 },
    { sampleRate: 48000.5 },
    { sampleRate: NaN },
    { sampleRate: '48000' },
    { channels: 0 },
    { channels: -1 },
    { channels: 1.5 },
    { bitsPerSample: 0 },
    { bitsPerSample: 12 },
    { bitsPerSample: 64 },
    { bitsPerSample: '16' },
  ]) {
    assert.throws(() => buildWavHeader(4, options), /Invalid WAV/u, `options ${JSON.stringify(options)} must throw`);
  }
  // byteRate that does not fit in 32 bits.
  assert.throws(
    () => buildWavHeader(4, { sampleRate: 0x40000000, channels: 2, bitsPerSample: 16 }),
    /byteRate/u,
  );
});

// ---------------------------------------------------------------------------
// 2. lib/wav.js: buildWav / parseWav / extract / merge
// ---------------------------------------------------------------------------

test('buildWav: header + concatenated PCM exactly; single chunk, chunk array and views', () => {
  const pcm = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const single = buildWav(pcm);
  assert.equal(single.length, WAV_HEADER_BYTES + pcm.length);
  assert.deepEqual(single.subarray(0, WAV_HEADER_BYTES), buildWavHeader(pcm.length));
  assert.deepEqual(single.subarray(WAV_HEADER_BYTES), pcm);

  // ArrayBuffer input and an ArrayBuffer view with a non-zero byteOffset.
  const fromBuffer = buildWav(pcm.buffer.slice(0));
  assert.deepEqual(fromBuffer, single);
  const padded = new Uint8Array([9, 9, ...pcm, 8, 8]);
  const fromView = buildWav(padded.subarray(2, 2 + pcm.length));
  assert.deepEqual(fromView, single);

  // Iterable of chunks (including empty chunks) is concatenated in order.
  const chunked = buildWav([new Uint8Array([1, 2]), new Uint8Array(0), new Uint8Array([3, 4, 5, 6])]);
  assert.deepEqual(chunked, single);

  const parsed = parseWav(chunked);
  assert.deepEqual(parsed.pcm, pcm, 'parsed PCM must equal the input bytes');
  assert.equal(parsed.dataLength, pcm.length);
  assert.equal(parsed.durationMs, 3 / 48000 * 1000, '3 mono 16-bit samples = 3 frames');

  // Odd byte totals are rejected for 16-bit PCM (sample alignment).
  assert.throws(() => buildWav(new Uint8Array([1, 2, 3])), /not aligned to blockAlign 2/u);
  assert.throws(
    () => buildWav([new Uint8Array([1]), new Uint8Array([2, 3])]),
    /not aligned to blockAlign 2/u,
    'chunks are summed before the alignment check (1 + 2 = 3 bytes)',
  );

  // Invalid chunk containers throw a TypeError.
  assert.throws(() => buildWav(42), TypeError);
  assert.throws(() => buildWav(undefined), TypeError);
  assert.throws(() => buildWav([1, 2, 3, 4]), TypeError);

  // 8-bit PCM has blockAlign 1, so odd lengths are allowed there.
  const eightBit = buildWav(new Uint8Array([1, 2, 3]), { bitsPerSample: 8 });
  assert.equal(parseWav(eightBit).dataLength, 3);
});

function rawChunk(id, payload) {
  const pad = payload.length & 1;
  const bytes = new Uint8Array(8 + payload.length + pad);
  for (let index = 0; index < 4; index += 1) bytes[index] = id.charCodeAt(index);
  new DataView(bytes.buffer).setUint32(4, payload.length, true);
  bytes.set(payload, 8);
  return bytes;
}

function fmtChunk(options = {}) {
  const {
    audioFormat = 1,
    channels = 1,
    sampleRate = 48000,
    bitsPerSample = 16,
    blockAlign = channels * (bitsPerSample / 8),
    byteRate = sampleRate * blockAlign,
  } = options;
  const payload = new Uint8Array(16);
  const view = new DataView(payload.buffer);
  view.setUint16(0, audioFormat, true);
  view.setUint16(2, channels, true);
  view.setUint32(4, sampleRate, true);
  view.setUint32(8, byteRate, true);
  view.setUint16(12, blockAlign, true);
  view.setUint16(14, bitsPerSample, true);
  return rawChunk('fmt ', payload);
}

function assembleWav(chunks, { riff = 'RIFF', wave = 'WAVE' } = {}) {
  const total = 12 + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  for (let index = 0; index < 4; index += 1) out[index] = riff.charCodeAt(index);
  new DataView(out.buffer).setUint32(4, total - 8, true);
  for (let index = 0; index < 4; index += 1) out[8 + index] = wave.charCodeAt(index);
  let offset = 12;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

test('parseWav: parses canonical WAV, skips unknown chunks with odd-size padding, reports fields', () => {
  const canonical = buildWav(new Uint8Array([1, 2, 3, 4]));
  const parsed = parseWav(canonical);
  assert.equal(parsed.audioFormat, 1);
  assert.equal(parsed.channels, 1);
  assert.equal(parsed.sampleRate, 48000);
  assert.equal(parsed.bitsPerSample, 16);
  assert.equal(parsed.blockAlign, 2);
  assert.equal(parsed.byteRate, 96000);
  assert.equal(parsed.dataOffset, 44);
  assert.equal(parsed.dataLength, 4);
  assert.deepEqual(parsed.pcm, new Uint8Array([1, 2, 3, 4]));
  assert.ok(parsed.pcm instanceof Uint8Array);
  assert.ok(Math.abs(parsed.durationMs - (2 / 48000) * 1000) < 1e-9);

  // Unknown chunk with an ODD payload (3 bytes + 1 pad) BEFORE fmt and data.
  const withJunk = assembleWav([
    rawChunk('JUNK', new Uint8Array([9, 8, 7])),
    fmtChunk(),
    rawChunk('data', new Uint8Array([1, 2, 3, 4])),
  ]);
  // 12 RIFF/WAVE + (8+3+1) JUNK + (8+16) fmt + 8 data header = 56.
  const junkParsed = parseWav(withJunk);
  assert.equal(junkParsed.dataOffset, 56, 'data payload starts after the padded JUNK + fmt chunks');
  assert.equal(junkParsed.dataLength, 4);
  assert.deepEqual(junkParsed.pcm, new Uint8Array([1, 2, 3, 4]));
  assert.equal(junkParsed.channels, 1);
  assert.equal(junkParsed.sampleRate, 48000);

  // A second unknown chunk after the data chunk is also skipped harmlessly.
  const withTrailing = assembleWav([
    fmtChunk(),
    rawChunk('data', new Uint8Array([1, 2])),
    rawChunk('LIST', new Uint8Array([1, 2, 3, 4, 5])),
  ]);
  assert.deepEqual(parseWav(withTrailing).pcm, new Uint8Array([1, 2]));

  // ArrayBuffer input works too.
  assert.deepEqual(parseWav(canonical.buffer.slice(0)).pcm, new Uint8Array([1, 2, 3, 4]));

  // Invalid containers throw a TypeError.
  assert.throws(() => parseWav('RIFF'), TypeError);
  assert.throws(() => parseWav(null), TypeError);
});

test('parseWav rejects short, non-RIFF, non-WAVE, truncated and malformed WAV files', () => {
  assert.throws(() => parseWav(new Uint8Array(0)), /file too short/u);
  assert.throws(() => parseWav(new Uint8Array(11)), /file too short/u);

  const canonical = assembleWav([fmtChunk(), rawChunk('data', new Uint8Array([1, 2, 3, 4]))]);
  assert.equal(parseWav(canonical).dataLength, 4);

  assert.throws(
    () => parseWav(assembleWav([fmtChunk(), rawChunk('data', new Uint8Array([1, 2]))], { riff: 'RIFX' })),
    /missing RIFF header/u,
  );
  assert.throws(
    () => parseWav(assembleWav([fmtChunk(), rawChunk('data', new Uint8Array([1, 2]))], { wave: 'AVI ' })),
    /missing WAVE form type/u,
  );

  // Declared chunk size runs past the end of the buffer.
  assert.throws(() => parseWav(canonical.slice(0, canonical.length - 2)), /truncated "data" chunk/u);
  const truncatedFmt = assembleWav([fmtChunk()]);
  assert.throws(() => parseWav(truncatedFmt.slice(0, 20)), /truncated "fmt " chunk/u);

  // Missing fmt / missing data.
  assert.throws(
    () => parseWav(assembleWav([rawChunk('data', new Uint8Array([1, 2]))])),
    /missing fmt chunk/u,
  );
  assert.throws(() => parseWav(assembleWav([fmtChunk()])), /missing data chunk/u);

  // fmt chunk too small and non-PCM format.
  assert.throws(
    () => parseWav(assembleWav([rawChunk('fmt ', new Uint8Array(8)), rawChunk('data', new Uint8Array([1, 2]))])),
    /fmt chunk too small/u,
  );
  assert.throws(
    () =>
      parseWav(
        assembleWav([
          fmtChunk({ audioFormat: 3, byteRate: 48000 * 4, blockAlign: 4, bitsPerSample: 32 }),
          rawChunk('data', new Uint8Array([1, 2, 3, 4])),
        ]),
      ),
    /unsupported audioFormat 3/u,
  );

  // Zeroed field guards.
  const withFmt = (options) => assembleWav([fmtChunk(options), rawChunk('data', new Uint8Array([1, 2]))]);
  assert.throws(() => parseWav(withFmt({ channels: 0, blockAlign: 2, byteRate: 96000 })), /zero channels/u);
  assert.throws(() => parseWav(withFmt({ sampleRate: 0 })), /zero sampleRate/u);
  assert.throws(() => parseWav(withFmt({ blockAlign: 0, byteRate: 0 })), /zero blockAlign/u);
  assert.throws(
    () => parseWav(withFmt({ bitsPerSample: 0, blockAlign: 2, byteRate: 96000 })),
    /zero bitsPerSample/u,
  );
  assert.throws(
    () => parseWav(withFmt({ byteRate: 0, blockAlign: 2, bitsPerSample: 16 })),
    /zero byteRate/u,
  );
});

test('extractPcmFromWav strips the header, validates 48k/mono/16-bit and sample alignment', () => {
  const pcm = new Uint8Array([0x34, 0x12, 0xfe, 0xff, 0x05, 0x00]);
  const wav = buildWav(pcm);
  assert.deepEqual(extractPcmFromWav(wav), pcm, 'header stripped, exact PCM returned');

  // Works when the source WAV has extra metadata before fmt/data.
  const withJunk = assembleWav([rawChunk('JUNK', new Uint8Array([7])), fmtChunk(), rawChunk('data', pcm)]);
  assert.deepEqual(extractPcmFromWav(withJunk), pcm);

  // Wrong sample rate / channels / bit depth.
  assert.throws(() => extractPcmFromWav(buildWav(pcm, { sampleRate: 44100 })), /sample rate.*48000.*44100/u);
  assert.throws(
    () => extractPcmFromWav(buildWav(new Uint8Array(8), { channels: 2 })),
    /channels.*1.*2/u,
  );
  assert.throws(() => extractPcmFromWav(buildWav(pcm, { bitsPerSample: 8 })), /bits per sample.*16.*8/u);

  // Non-PCM files are refused.
  assert.throws(
    () =>
      extractPcmFromWav(
        assembleWav([
          fmtChunk({ audioFormat: 3, byteRate: 48000 * 4, blockAlign: 4, bitsPerSample: 32 }),
          rawChunk('data', new Uint8Array([1, 2, 3, 4])),
        ]),
      ),
    /PCM|audioFormat/u,
  );

  // Data length not a multiple of blockAlign (3 bytes of 16-bit mono).
  const unaligned = assembleWav([fmtChunk(), rawChunk('data', new Uint8Array([1, 2, 3]))]);
  assert.throws(() => extractPcmFromWav(unaligned), /not aligned to blockAlign 2/u);

  // Expected format can be overridden explicitly.
  const mono8k = buildWav(pcm, { sampleRate: 8000, bitsPerSample: 8 });
  assert.deepEqual(
    extractPcmFromWav(mono8k, { sampleRate: 8000, channels: 1, bitsPerSample: 8 }),
    pcm,
  );
  assert.throws(() => extractPcmFromWav(mono8k, { sampleRate: 16000 }), /sample rate/u);
});

test('mergeWavFrames: strips every header, preserves exact PCM bytes and sample order, computes duration', () => {
  const pcm1 = new Uint8Array([0x34, 0x12, 0xfe, 0xff]); // samples 0x1234, -2
  const pcm2 = new Uint8Array([0x05, 0x00, 0x00, 0x7f]); // samples 5, 32512
  const frame1 = buildWav(pcm1);
  const frame2 = buildWav(pcm2);

  const merged = mergeWavFrames([frame1, frame2]);
  const expected = buildWav([pcm1, pcm2]);
  assert.deepEqual(merged, expected, 'merged WAV = one canonical header + concatenated PCM');
  assert.deepEqual(merged.subarray(0, WAV_HEADER_BYTES), buildWavHeader(pcm1.length + pcm2.length));
  assert.equal(merged.length, WAV_HEADER_BYTES + pcm1.length + pcm2.length);

  const parsed = parseWav(merged);
  assert.deepEqual(parsed.pcm, concatBytes(pcm1, pcm2));
  assert.equal(parsed.dataLength, 8);

  // Compare sample values (little-endian int16) to prove no byte/sample shift.
  const samples = new Int16Array(parsed.pcm.buffer.slice(parsed.pcm.byteOffset, parsed.pcm.byteOffset + parsed.pcm.byteLength));
  assert.deepEqual([...samples], [0x1234, -2, 5, 32512]);

  // 48000 mono 16-bit samples = exactly 1000 ms split across two frames.
  const firstSamples = 30000;
  const secondSamples = 18000;
  const partA = new Uint8Array(firstSamples * 2);
  const partB = new Uint8Array(secondSamples * 2);
  for (let index = 0; index < partA.length; index += 1) partA[index] = (index * 13 + 5) & 0xff;
  for (let index = 0; index < partB.length; index += 1) partB[index] = (index * 7 + 3) & 0xff;
  const mergedLong = mergeWavFrames([buildWav(partA), buildWav(partB)]);
  const longParsed = parseWav(mergedLong);
  assert.equal(longParsed.dataLength, (firstSamples + secondSamples) * 2);
  assert.ok(Math.abs(longParsed.durationMs - 1000) < 1e-9, `expected 1000 ms, got ${longParsed.durationMs}`);
  assert.deepEqual(longParsed.pcm, concatBytes(partA, partB));

  // Empty frame list -> intentional header-only WAV (0 samples, 0 ms).
  const empty = mergeWavFrames([]);
  assert.equal(empty.length, WAV_HEADER_BYTES);
  assert.deepEqual(empty, buildWavHeader(0));
  const emptyParsed = parseWav(empty);
  assert.equal(emptyParsed.dataLength, 0);
  assert.equal(emptyParsed.pcm.length, 0);
  assert.equal(emptyParsed.durationMs, 0);

  // A frame with the wrong format rejects the whole merge.
  assert.throws(
    () => mergeWavFrames([frame1, buildWav(pcm2, { sampleRate: 44100 })]),
    /sample rate.*48000.*44100/u,
  );
  assert.throws(() => mergeWavFrames([buildWav(pcm2, { channels: 2 })]), /channels/u);
  assert.throws(() => mergeWavFrames([buildWav(pcm2, { bitsPerSample: 8 })]), /bits per sample/u);
  assert.throws(() => mergeWavFrames([new TextEncoder().encode('definitely not a wav file')]), /Invalid WAV/u);
  assert.throws(() => mergeWavFrames(null), TypeError);
  assert.throws(() => mergeWavFrames(123), TypeError);

  // Inputs are never mutated.
  assert.deepEqual(frame1, buildWav(pcm1));
  assert.deepEqual(frame2, buildWav(pcm2));
  assert.deepEqual(pcm1, new Uint8Array([0x34, 0x12, 0xfe, 0xff]));
});

// ---------------------------------------------------------------------------
// 3. lib/wav.js: base64 and safe filenames
// ---------------------------------------------------------------------------

test('bytesToBase64 / base64ToBytes: deterministic round-trip incl. chunk boundaries; rejects bad input', () => {
  assert.equal(bytesToBase64(new Uint8Array([1, 2, 3])), 'AQID');
  assert.equal(bytesToBase64(new Uint8Array([0xff, 0xfe])), Buffer.from([0xff, 0xfe]).toString('base64'));
  assert.equal(bytesToBase64(new Uint8Array(0)), '');
  assert.equal(base64ToBytes('').length, 0);
  assert.deepEqual(base64ToBytes(' AQID\n'), new Uint8Array([1, 2, 3]), 'whitespace is ignored');

  // Sizes around the 0x6000 internal chunk boundary (and multi-chunk files).
  for (const size of [1, 2, 3, 4, 0x5fff, 0x6000, 0x6001, 0x6000 + 100, 0x6000 * 2 + 7]) {
    const bytes = new Uint8Array(size);
    for (let index = 0; index < size; index += 1) bytes[index] = (index * 31 + 7) & 0xff;
    const encoded = bytesToBase64(bytes);
    assert.equal(encoded, Buffer.from(bytes).toString('base64'), `base64 matches Buffer for ${size} bytes`);
    assert.deepEqual(base64ToBytes(encoded), bytes, `round-trip for ${size} bytes`);
    assert.deepEqual(base64ToBytes(encoded.replace(/(.{76})/gu, '$1\n')), bytes, 'MIME line breaks decode too');
  }

  // Invalid inputs.
  for (const bad of ['abc', [1, 2, 3], new ArrayBuffer(4), new Int16Array(2), null, undefined, 42]) {
    assert.throws(() => bytesToBase64(bad), TypeError, `bytesToBase64(${String(bad)}) must throw TypeError`);
  }
  for (const bad of [123, null, undefined, new Uint8Array([1]), ['AQID'], {}]) {
    assert.throws(() => base64ToBytes(bad), TypeError, `base64ToBytes(${String(bad)}) must throw TypeError`);
  }
  assert.throws(() => base64ToBytes('***'), /Invalid base64 data/u);
  assert.throws(() => base64ToBytes('@@@not-base64@@@'), /Invalid base64 data/u);
});

test('wavFilename: UTC read-aloud-YYYYMMDD-HHMMSS.wav, safe charset, rejects invalid dates', () => {
  assert.equal(wavFilename(new Date('2026-12-17T01:02:03Z')), 'read-aloud-20261217-010203.wav');
  assert.equal(wavFilename(new Date('2026-01-02T03:04:05Z')), 'read-aloud-20260102-030405.wav');
  // Offset input is converted to UTC (2026-12-31T23:59:59-02:00 = 2027-01-01T01:59:59Z).
  assert.equal(wavFilename(new Date('2026-12-31T23:59:59-02:00')), 'read-aloud-20270101-015959.wav');
  // Fractional seconds are truncated, not rounded.
  assert.equal(wavFilename(new Date('2026-12-17T01:02:03.999Z')), 'read-aloud-20261217-010203.wav');

  const safe = /^read-aloud-\d{8}-\d{6}\.wav$/u;
  assert.match(wavFilename(new Date('2030-07-04T12:34:56Z')), safe);
  assert.match(wavFilename(), safe, 'default argument uses the current time and stays safe');

  for (const bad of [new Date('not a date'), new Date(NaN), '2026-12-17T01:02:03Z', null, 123, {}]) {
    assert.throws(() => wavFilename(bad), TypeError, `wavFilename(${String(bad)}) must throw TypeError`);
  }
});

// ---------------------------------------------------------------------------
// 4. constants: additive EXPORT_MSG / EXPORT_LIMITS / menu id
// ---------------------------------------------------------------------------

test('constants: EXPORT_MSG / EXPORT_LIMITS / MENU_IDS.EXPORT_SELECTION are additive and frozen', () => {
  assert.deepEqual(EXPORT_MSG, {
    START: 'tts/export',
    BLOB_START: 'tts/export/blob-start',
    BLOB_CHUNK: 'tts/export/blob-chunk',
    BLOB_COMMIT: 'tts/export/blob-commit',
  });
  assert.equal(MENU_IDS.EXPORT_SELECTION, 'tts-menu-export-audio');

  assert.deepEqual(EXPORT_LIMITS, {
    maxChars: 3000,
    maxBytes: 24 * 1024 * 1024,
    timeoutMs: 10 * 60_000,
  });
  assert.equal(EXPORT_LIMITS.maxBytes, 25_165_824);
  assert.equal(EXPORT_LIMITS.timeoutMs, 600_000);
  assert.ok(Object.isFrozen(EXPORT_LIMITS), 'EXPORT_LIMITS must be frozen');
  assert.throws(() => {
    'use strict';
    EXPORT_LIMITS.maxChars = 1;
  }, TypeError);
  assert.equal(EXPORT_LIMITS.maxChars, 3000);

  assert.ok(ENGINES.includes('system') && ENGINES.includes('native'), 'engine modes unchanged');

  // EXPORT_MSG is namespaced and disjoint from every existing message table.
  const existing = new Set([
    ...Object.values(MSG),
    ...Object.values(PLAYBACK_MSG),
    ...Object.values(CONTEXT_MSG),
    ...Object.values(CACHE_MSG),
  ]);
  const exportValues = Object.values(EXPORT_MSG);
  assert.equal(new Set(exportValues).size, exportValues.length, 'EXPORT_MSG values must be unique');
  for (const value of exportValues) {
    assert.equal(typeof value, 'string');
    assert.match(
      value,
      /^tts\/export(?:\/blob-(?:start|chunk|commit))?$/u,
      `export message type must be namespaced tts/export*: ${value}`,
    );
    assert.ok(!existing.has(value), `EXPORT_MSG value ${value} must not collide with another message`);
  }
  // The blob staging messages are background -> offscreen only; START is the
  // single content/extension-page -> background entry point.
  assert.equal(EXPORT_MSG.BLOB_START.startsWith(`${EXPORT_MSG.START}/`), true);
  assert.equal(EXPORT_MSG.BLOB_CHUNK.startsWith(`${EXPORT_MSG.START}/`), true);
  assert.equal(EXPORT_MSG.BLOB_COMMIT.startsWith(`${EXPORT_MSG.START}/`), true);

  // Additive: the pre-existing key sets stay unchanged.
  assert.deepEqual(Object.keys(MSG).sort(), [
    'EVENT',
    'HELLO',
    'NATIVE_CONNECT',
    'NATIVE_FRAME',
    'NATIVE_SPEAK',
    'NATIVE_STATUS',
    'NATIVE_STOP',
    'NATIVE_VOICES',
    'NATIVE_WARM',
    'SPEAK',
    'STATUS',
    'STOP',
    'VOICES',
    'WARM',
  ]);
  assert.deepEqual(Object.keys(PLAYBACK_MSG).sort(), ['PAUSE', 'RESUME', 'UPDATE']);
  assert.equal(MENU_IDS.EXPORT_SELECTION.startsWith('tts-menu-'), true);
  assert.equal(new Set(Object.values(MENU_IDS)).size, Object.values(MENU_IDS).length, 'menu ids unique');
});

// ---------------------------------------------------------------------------
// 5. background.js runtime: mocked chrome + fake native port + fake downloads
// ---------------------------------------------------------------------------

function createExportChromeMock(options = {}) {
  const listeners = {
    runtimeMessage: [],
    runtimeConnect: [],
    onInstalled: [],
    onStartup: [],
    storageChanged: [],
    menuClicked: [],
    command: [],
    tabActivated: [],
    tabRemoved: [],
  };
  const calls = {
    runtimeMessages: [],
    tabMessages: [],
    connectNative: [],
    downloads: [],
    offscreenCreated: [],
    menuCreated: [],
    menuRemovedAll: 0,
    menuUpdates: [],
    tabQueries: [],
  };

  let offscreenExists = options.offscreenExists === true;
  let customSend = options.onRuntimeSend;
  let downloadHandler = options.onDownload || (() => 1);
  const portListeners = { message: [], disconnect: [] };

  // Emulated offscreen Blob staging protocol (EXPORT_MSG.BLOB_*): start opens a
  // buffer, chunks decode base64 and append, commit concatenates the exact bytes
  // and returns a deterministic `blob:` URL. Exposed on mock.blobs for asserts.
  const blobBuffers = new Map();
  const committedBlobs = [];
  let blobUrlSeq = 0;

  function emulateBlobSend(message) {
    if (!message || message.target !== TARGET.OFFSCREEN) return undefined;
    if (message.type === EXPORT_MSG.BLOB_START) {
      const id = typeof message.id === 'string' ? message.id.trim() : '';
      if (!id) return { ok: false, error: 'Thiếu mã bộ đệm WAV.' };
      if (blobBuffers.has(id)) return { ok: false, error: 'Bộ đệm WAV đã tồn tại.' };
      blobBuffers.set(id, { parts: [], bytes: 0 });
      return { ok: true };
    }
    if (message.type === EXPORT_MSG.BLOB_CHUNK) {
      const id = typeof message.id === 'string' ? message.id.trim() : '';
      const entry = id ? blobBuffers.get(id) : null;
      if (!entry) return { ok: false, error: 'Không tìm thấy bộ đệm WAV.' };
      let chunk;
      try {
        chunk = base64ToBytes(String(message.bytes_b64 ?? ''));
      } catch {
        return { ok: false, error: 'Dữ liệu WAV không hợp lệ.' };
      }
      entry.parts.push(chunk);
      entry.bytes += chunk.length;
      return { ok: true, bytes: entry.bytes };
    }
    if (message.type === EXPORT_MSG.BLOB_COMMIT) {
      const id = typeof message.id === 'string' ? message.id.trim() : '';
      const entry = id ? blobBuffers.get(id) : null;
      if (!entry) return { ok: false, error: 'Không tìm thấy bộ đệm WAV.' };
      blobBuffers.delete(id);
      const total = entry.parts.reduce((sum, part) => sum + part.length, 0);
      const data = new Uint8Array(total);
      let offset = 0;
      for (const part of entry.parts) {
        data.set(part, offset);
        offset += part.length;
      }
      blobUrlSeq += 1;
      const url = `blob:chrome-extension://test-extension-id/wav-${blobUrlSeq}`;
      committedBlobs.push({ id, url, bytes: total, data });
      return { ok: true, url, bytes: total };
    }
    return undefined;
  }

  let runtimeSendHandler = (message, chromeObj) => {
    if (typeof customSend === 'function') {
      const custom = customSend(message, chromeObj);
      if (custom !== undefined) return custom;
    }
    const blob = emulateBlobSend(message);
    if (blob !== undefined) return blob;
    return { ok: true };
  };

  const port = {
    name: 'native',
    posted: [],
    disconnected: 0,
    postMessage(payload) {
      port.posted.push(payload);
    },
    disconnect() {
      port.disconnected += 1;
    },
    onMessage: { addListener: (fn) => portListeners.message.push(fn) },
    onDisconnect: { addListener: (fn) => portListeners.disconnect.push(fn) },
  };

  const chrome = {
    runtime: {
      id: 'test-extension-id',
      lastError: undefined,
      getURL: (p) => `chrome-extension://test-extension-id/${p}`,
      getContexts: async () =>
        offscreenExists ? [{ contextType: 'OFFSCREEN_DOCUMENT', contextId: 'off-1' }] : [],
      sendMessage: (message) => {
        calls.runtimeMessages.push(message);
        try {
          return Promise.resolve(runtimeSendHandler(message, chrome));
        } catch (error) {
          return Promise.reject(error);
        }
      },
      connectNative: (name) => {
        calls.connectNative.push(name);
        if (options.connectNativeError) throw new Error(options.connectNativeError);
        return port;
      },
      onMessage: { addListener: (fn) => listeners.runtimeMessage.push(fn) },
      onConnect: { addListener: (fn) => listeners.runtimeConnect.push(fn) },
      onInstalled: { addListener: (fn) => listeners.onInstalled.push(fn) },
      onStartup: { addListener: (fn) => listeners.onStartup.push(fn) },
    },
    storage: {
      sync: {
        get: async (defaults) => ({
          ...(defaults && typeof defaults === 'object' ? { ...defaults } : {}),
          ...(options.storage || {}),
        }),
        set: async () => {},
      },
      onChanged: { addListener: (fn) => listeners.storageChanged.push(fn) },
    },
    offscreen: {
      createDocument: async (opts) => {
        calls.offscreenCreated.push(opts);
        offscreenExists = true;
      },
      closeDocument: async () => {
        offscreenExists = false;
      },
    },
    tabs: {
      query: async (query) => {
        calls.tabQueries.push(query);
        return options.activeTabs ?? [{ id: 7 }];
      },
      sendMessage: async (tabId, message, sendOptions) => {
        // Capture the optional third argument only when supplied so existing
        // broadcast assertions (deepEqual { tabId, message }) keep working.
        const entry = sendOptions === undefined ? { tabId, message } : { tabId, message, options: sendOptions };
        calls.tabMessages.push(entry);
        return { ok: true };
      },
      onActivated: { addListener: (fn) => listeners.tabActivated.push(fn) },
      onRemoved: { addListener: (fn) => listeners.tabRemoved.push(fn) },
    },
    contextMenus: {
      create: (opts) => {
        calls.menuCreated.push(opts);
      },
      removeAll: (callback) => {
        calls.menuRemovedAll += 1;
        if (typeof callback === 'function') callback();
      },
      update: (id, props) => {
        calls.menuUpdates.push({ id, props });
        return Promise.resolve();
      },
      onClicked: { addListener: (fn) => listeners.menuClicked.push(fn) },
    },
    commands: {
      onCommand: { addListener: (fn) => listeners.command.push(fn) },
    },
    downloads: {
      download: (opts) => {
        calls.downloads.push(opts);
        try {
          return Promise.resolve(downloadHandler(opts));
        } catch (error) {
          return Promise.reject(error);
        }
      },
    },
  };

  return {
    chrome,
    port,
    listeners,
    calls,
    blobs: {
      pending: blobBuffers,
      committed: committedBlobs,
      lastCommitted() {
        return committedBlobs.at(-1) || null;
      },
    },
    emitMessage(frame) {
      for (const fn of [...portListeners.message]) fn(frame);
    },
    emitDisconnect() {
      for (const fn of [...portListeners.disconnect]) fn();
    },
    setRuntimeSendHandler(handler) {
      customSend = handler;
    },
    setDownloadHandler(handler) {
      downloadHandler = handler;
    },
  };
}

let backgroundImportCount = 0;
async function loadBackground(mock) {
  globalThis.chrome = mock.chrome;
  backgroundImportCount += 1;
  const url = new URL(`../background.js?wav-case=${backgroundImportCount}`, import.meta.url).href;
  return import(url);
}

const EXTENSION_SENDER = {
  id: 'test-extension-id',
  url: 'chrome-extension://test-extension-id/popup.html',
};
const CONTENT_SENDER = { tab: { id: 7 } };

/** Dispatch a runtime message and resolve with sendResponse's value. */
function dispatchRuntimeMessage(mock, message, sender = {}, timeoutMs = 3_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('sendResponse was not called within the timeout'));
      }
    }, timeoutMs);
    for (const listener of mock.listeners.runtimeMessage) {
      listener(message, sender, (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      });
    }
  });
}

function exportEventsToTab(mock, tabId = 7) {
  return mock.calls.tabMessages
    .filter((entry) => entry.tabId === tabId && entry.message?.type === 'export')
    .map((entry) => entry.message);
}

function exportEventsToRuntime(mock) {
  return mock.calls.runtimeMessages.filter((message) => message?.type === 'export');
}

function startExportViaContent(mock, text, sender = CONTENT_SENDER) {
  return dispatchRuntimeMessage(
    mock,
    { target: TARGET.BACKGROUND, type: EXPORT_MSG.START, text },
    sender,
  );
}

async function waitForSpeakFrame(mock, predicate = () => true) {
  return waitFor(
    () => mock.port.posted.find((frame) => frame.type === 'speak' && predicate(frame)),
    'host speak frame',
  );
}

function emitWavFrame(mock, requestId, seq, pcmBytes, extra = {}) {
  mock.emitMessage({
    ok: true,
    request_id: requestId,
    seq,
    final: extra.final === true,
    sample_rate: 48000,
    audio_b64: bytesToBase64(buildWav(pcmBytes)),
  });
}

function nativeFramesRelayed(mock) {
  return mock.calls.runtimeMessages.filter((message) => message?.type === MSG.NATIVE_FRAME);
}

const BLOB_TYPES = [EXPORT_MSG.BLOB_START, EXPORT_MSG.BLOB_CHUNK, EXPORT_MSG.BLOB_COMMIT];

function blobMessages(mock) {
  return mock.calls.runtimeMessages.filter(
    (message) => message?.target === TARGET.OFFSCREEN && BLOB_TYPES.includes(message.type),
  );
}

test('context menu "Tải audio (.wav)": sends export-selection to the tab; empty selection toasts NO_SELECTION', async () => {
  const mock = createExportChromeMock();
  const mod = await loadBackground(mock);

  const selected = await mod.handleContextMenuClick(
    { menuItemId: MENU_IDS.EXPORT_SELECTION, selectionText: '  Xin chào  ' },
    { id: 7 },
  );
  assert.deepEqual(selected, { ok: true, delivered: true });
  assert.deepEqual(mock.calls.tabMessages.at(-1), {
    tabId: 7,
    message: {
      target: TARGET.UI,
      type: 'command',
      action: 'export-selection',
      text: 'Xin chào',
    },
    options: { frameId: 0 },
  });
  assert.equal(mock.calls.downloads.length, 0, 'the content script starts the export, not the menu click');

  // Empty / whitespace-only / missing selection -> toast + NO_SELECTION, no command.
  for (const info of [
    { menuItemId: MENU_IDS.EXPORT_SELECTION, selectionText: '   ' },
    { menuItemId: MENU_IDS.EXPORT_SELECTION, selectionText: '' },
    { menuItemId: MENU_IDS.EXPORT_SELECTION },
  ]) {
    const before = mock.calls.tabMessages.length;
    const empty = await mod.handleContextMenuClick(info, { id: 7 });
    assert.deepEqual(empty, { ok: false, code: 'NO_SELECTION' });
    const messages = mock.calls.tabMessages.slice(before);
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0], {
      tabId: 7,
      message: {
        target: TARGET.UI,
        type: 'toast',
        message: 'Chưa có đoạn văn bản nào được chọn.',
        duration: 4000,
      },
    });
  }
});

test('context menu "Tải audio (.wav)" targets the clicked frame (info.frameId); invalid/missing defaults to 0; read-selection stays broadcast', async () => {
  const mock = createExportChromeMock();
  const mod = await loadBackground(mock);

  // Clicked iframe (frameId 5): only that frame's content script receives the command.
  const iframeResult = await mod.handleContextMenuClick(
    { menuItemId: MENU_IDS.EXPORT_SELECTION, selectionText: '  Đoạn trong iframe  ', frameId: 5 },
    { id: 7 },
  );
  assert.deepEqual(iframeResult, { ok: true, delivered: true });
  assert.deepEqual(mock.calls.tabMessages.at(-1), {
    tabId: 7,
    message: {
      target: TARGET.UI,
      type: 'command',
      action: 'export-selection',
      text: 'Đoạn trong iframe',
    },
    options: { frameId: 5 },
  });

  // Explicit top frame 0.
  const topResult = await mod.handleContextMenuClick(
    { menuItemId: MENU_IDS.EXPORT_SELECTION, selectionText: 'Đoạn trên cùng', frameId: 0 },
    { id: 7 },
  );
  assert.deepEqual(topResult, { ok: true, delivered: true });
  assert.deepEqual(mock.calls.tabMessages.at(-1).options, { frameId: 0 });
  assert.equal(mock.calls.tabMessages.at(-1).message.text, 'Đoạn trên cùng');

  // Missing / negative / null / non-integer frameId -> top frame 0.
  for (const frameId of [undefined, null, -1, -5, '5', 1.5, NaN, Infinity]) {
    const info = { menuItemId: MENU_IDS.EXPORT_SELECTION, selectionText: 'Xin chào' };
    if (frameId !== undefined) info.frameId = frameId;
    const result = await mod.handleContextMenuClick(info, { id: 7 });
    assert.deepEqual(result, { ok: true, delivered: true }, `frameId ${String(frameId)} must still deliver`);
    const entry = mock.calls.tabMessages.at(-1);
    assert.deepEqual(entry.options, { frameId: 0 }, `frameId ${String(frameId)} must default to 0`);
    assert.equal(entry.tabId, 7);
    assert.deepEqual(entry.message, {
      target: TARGET.UI,
      type: 'command',
      action: 'export-selection',
      text: 'Xin chào',
    });
  }

  // Response shape is unchanged (delivered true) and the command is sent once per click.
  const beforeEmpty = mock.calls.tabMessages.length;
  const empty = await mod.handleContextMenuClick(
    { menuItemId: MENU_IDS.EXPORT_SELECTION, selectionText: '   ', frameId: 5 },
    { id: 7 },
  );
  assert.deepEqual(empty, { ok: false, code: 'NO_SELECTION' });
  const emptyMessages = mock.calls.tabMessages.slice(beforeEmpty);
  assert.equal(emptyMessages.length, 1);
  assert.equal(emptyMessages[0].message.type, 'toast');
  assert.equal('options' in emptyMessages[0], false, 'the empty-selection toast stays a plain tab broadcast');

  // READ_SELECTION keeps the existing 2-argument sendToTab (no frameId options).
  const readResult = await mod.handleContextMenuClick(
    { menuItemId: MENU_IDS.READ_SELECTION, selectionText: 'Xin chào', frameId: 5 },
    { id: 7 },
  );
  assert.deepEqual(readResult, { ok: true, delivered: true });
  const readEntry = mock.calls.tabMessages.at(-1);
  assert.deepEqual(readEntry.message, {
    target: TARGET.UI,
    type: 'command',
    action: 'read-selection',
    text: 'Xin chào',
  });
  assert.equal('options' in readEntry, false, 'read-selection must not pass frameId options');
});

test('background export: streams WAV frames in seq order (out of order host), downloads one merged WAV and never relays frames', async () => {
  const mock = createExportChromeMock();
  const mod = await loadBackground(mock);

  const pending = startExportViaContent(mock, 'Xin chào.');
  const started = await pending;
  assert.deepEqual(started, { ok: true, started: true, tabId: 7 });
  assert.ok(mock.calls.connectNative.includes(HOST_NAME), 'export must connect to the native host');

  const speak = await waitForSpeakFrame(mock);
  assert.equal(speak.type, 'speak');
  assert.equal(typeof speak.request_id, 'string');
  assert.ok(speak.request_id.length > 0, 'export speak needs a request_id');
  assert.equal(speak.text, 'Xin chào.', 'preprocessed text matches the simple input');
  assert.equal(speak.voice_id, voiceOrDefault(DEFAULTS.voiceId));
  assert.equal(speak.voice_id, DEFAULT_VOICE_ID);
  assert.equal(speak.speed, clampRate(DEFAULTS.rate));
  assert.equal(speak.speed, 1);
  assert.deepEqual(speak.options, speechOptionsFrom({ ...DEFAULTS, ...PAUSE_DEFAULTS }));
  assert.ok(mock.port.posted.some((frame) => frame.type === 'ping'), 'opening the native port still pings');

  const requestId = speak.request_id;
  const pcm1 = new Uint8Array([0x34, 0x12, 0xfe, 0xff]); // samples 0x1234, -2
  const pcm2 = new Uint8Array([0x05, 0x00, 0x00, 0x7f]); // samples 5, 32512
  const frame1 = buildWav(pcm1);
  const frame2 = buildWav(pcm2);

  // Host sends seq 1 (final) first, then the done frame, then the late seq 0.
  mock.emitMessage({
    ok: true,
    request_id: requestId,
    seq: 1,
    final: true,
    sample_rate: 48000,
    audio_b64: bytesToBase64(frame2),
  });
  mock.emitMessage({ ok: true, request_id: requestId, done: true });
  await sleep(15);
  assert.equal(mock.calls.downloads.length, 0, 'must wait for the missing seq 0 before finalizing');

  mock.emitMessage({
    ok: true,
    request_id: requestId,
    seq: 0,
    final: false,
    sample_rate: 48000,
    audio_b64: bytesToBase64(frame1),
  });

  const download = await waitFor(() => mock.calls.downloads[0], 'chrome.downloads.download call');
  const doneEvent = await waitFor(
    () => exportEventsToTab(mock).find((event) => event.state === 'done'),
    'export done event on the tab',
  );

  // Download options + Blob URL (no data: URL).
  assert.equal(mock.calls.downloads.length, 1, 'exactly one download per export');
  assert.match(download.filename, /^read-aloud-\d{8}-\d{6}\.wav$/u);
  assert.equal(download.saveAs, false);
  assert.equal(download.conflictAction, 'uniquify');
  const committed = mock.blobs.lastCommitted();
  assert.ok(committed, 'the offscreen blob protocol must commit once');
  assert.match(committed.url, /^blob:chrome-extension:\/\/test-extension-id\/wav-\d+$/u);
  assert.equal(download.url, committed.url, 'chrome.downloads.download must receive the blob: URL');
  assert.ok(!download.url.startsWith('data:'), 'no data: URL may be used');

  // Blob protocol messages: START -> CHUNK(s) -> COMMIT, all to OFFSCREEN.
  const blobs = blobMessages(mock);
  assert.deepEqual(
    blobs.map((message) => message.type),
    [EXPORT_MSG.BLOB_START, EXPORT_MSG.BLOB_CHUNK, EXPORT_MSG.BLOB_COMMIT],
    'a small WAV uses exactly start + one chunk + commit',
  );
  const blobId = blobs[0].id;
  assert.equal(typeof blobId, 'string');
  assert.ok(blobId.length > 0);
  for (const message of blobs) assert.equal(message.id, blobId, 'all blob messages share one id');
  assert.equal(blobs[1].index, 0);
  assert.equal(mock.blobs.pending.size, 0, 'commit must release the staging buffer');

  // Reassemble the BLOB_CHUNK payloads: exact merged WAV, no extra/missing byte.
  const chunkBytes = blobs
    .filter((message) => message.type === EXPORT_MSG.BLOB_CHUNK)
    .map((message) => base64ToBytes(message.bytes_b64));
  const reassembled = concatBytes(...chunkBytes);
  const expected = mergeWavFrames([frame1, frame2]);
  assert.deepEqual(reassembled, expected, 'chunked bytes must equal the merged host frames');
  assert.deepEqual(committed.data, expected, 'committed blob must hold the exact expected WAV bytes');
  assert.equal(committed.bytes, expected.length);
  assert.deepEqual(parseWav(reassembled).pcm, new Uint8Array([...pcm1, ...pcm2]), 'seq order preserved, no byte shift');
  const samples = new Int16Array(
    reassembled.buffer.slice(
      parseWav(reassembled).dataOffset,
      parseWav(reassembled).dataOffset + parseWav(reassembled).dataLength,
    ),
  );
  assert.deepEqual([...samples], [0x1234, -2, 5, 32512]);

  // Export done event goes to the requesting tab and the popup runtime channel.
  assert.deepEqual(doneEvent, {
    target: TARGET.UI,
    type: 'export',
    state: 'done',
    filename: download.filename,
  });
  assert.ok(
    exportEventsToRuntime(mock).some(
      (event) =>
        event.target === TARGET.UI &&
        event.type === 'export' &&
        event.state === 'done' &&
        event.filename === download.filename,
    ),
    'popup runtime channel must receive the export done event',
  );

  // Frames were collected in the worker and NEVER relayed to the offscreen player;
  // the only traffic to the offscreen document is the blob staging protocol.
  assert.equal(nativeFramesRelayed(mock).length, 0, 'export frames must not be relayed as NATIVE_FRAME');
  const offscreenMessages = mock.calls.runtimeMessages.filter(
    (message) => message?.target === TARGET.OFFSCREEN,
  );
  assert.deepEqual(
    offscreenMessages.map((message) => message.type),
    [EXPORT_MSG.BLOB_START, EXPORT_MSG.BLOB_CHUNK, EXPORT_MSG.BLOB_COMMIT],
    'only blob staging messages may go to the offscreen document',
  );
  assert.ok(mock.calls.offscreenCreated.length >= 1, 'offscreen document is created for blob staging when absent');
  assert.ok(!mock.port.posted.some((frame) => frame.type === 'stop'), 'a clean export does not stop the host');

  // Privacy: the user's text is not in the filename, URL or export events.
  const metadata = JSON.stringify({
    filename: download.filename,
    url: download.url,
    doneEvent,
    events: exportEventsToRuntime(mock),
  });
  assert.ok(!metadata.includes('Xin chào'), 'export filename/URL/events must not contain user text');
});

test('background export: text goes through the same cleanText -> speech rules pipeline (no logging)', async () => {
  const mock = createExportChromeMock();
  const mod = await loadBackground(mock);

  const rawText = 'Xin chào **bạn** 😀!';
  const started = await startExportViaContent(mock, rawText);
  assert.deepEqual(started, { ok: true, started: true, tabId: 7 });
  const speak = await waitForSpeakFrame(mock);

  const cleaned = cleanText(rawText, {
    markdown: true,
    emoji: true,
    removeUrls: true,
    removeEmails: true,
    abbreviations: true,
  });
  const expected = prepareSpeechText(cleaned, {
    dictionary: DEFAULTS.speechDictionary,
    normalizeSpeech: true,
  });
  assert.equal(speak.text, expected, 'background must preprocess with cleanText + prepareSpeechText');
  assert.ok(!speak.text.includes('**'), 'markdown markers are stripped');
  assert.ok(!speak.text.includes('😀'), 'emoji is stripped');
  assert.notEqual(speak.text, rawText);

  // A pong clears the port's connect-ping watchdog, then abort the job so no
  // export timer outlives the test.
  mock.emitMessage({ type: 'pong', protocol: PROTOCOL });
  const stopped = await mod.stopPlaybackAction();
  assert.equal(stopped.ok, true);
  await waitFor(() => exportEventsToTab(mock).some((event) => event.code === 'CANCELLED'), 'CANCELLED event');
});

test('background export: engine "system" refuses with SYSTEM_ENGINE (OS voice cannot export), no host speak/download', async () => {
  const sentinel = 'BIMAT_ENGINE_9F3A';
  const mock = createExportChromeMock({ storage: { engine: 'system' } });
  const mod = await loadBackground(mock);

  const response = await startExportViaContent(mock, `Xin chào ${sentinel}.`);
  assert.equal(response.ok, false);
  assert.equal(response.code, 'SYSTEM_ENGINE');
  assert.match(response.error, /Giọng hệ điều hành không xuất được tệp WAV/u);
  assert.match(response.error, /VieNeu/u);

  assert.equal(mock.calls.connectNative.length, 0, 'system engine must never touch the native host');
  assert.equal(mock.port.posted.length, 0, 'no host frame may be posted');
  assert.equal(mock.calls.downloads.length, 0);
  assert.ok(exportEventsToTab(mock).length === 0, 'a refused start does not relay an export event');
  assert.ok(!JSON.stringify(response).includes(sentinel), 'the error must not contain user text');
  assert.ok(!JSON.stringify(mock.calls.runtimeMessages).includes(sentinel));
  assert.ok(!JSON.stringify(mock.calls.tabMessages).includes(sentinel));
});

test('background export: missing native host answers NATIVE_UNAVAILABLE with a clear host/OS-voice error, no download', async () => {
  const mock = createExportChromeMock({
    connectNativeError: 'Specified native messaging host not found.',
  });
  const mod = await loadBackground(mock);

  const response = await startExportViaContent(mock, 'Xin chào.');
  assert.equal(response.ok, false);
  assert.equal(response.code, 'NATIVE_UNAVAILABLE');
  assert.match(response.error, /Chưa kết nối được bộ đọc VieNeu/u);
  assert.match(response.error, /native host/u);
  assert.match(response.error, /Giọng hệ điều hành không xuất được tệp WAV/u);

  assert.ok(mock.calls.connectNative.includes(HOST_NAME));
  assert.equal(mock.port.posted.length, 0, 'no speak frame may be posted to a missing host');
  assert.equal(mock.calls.downloads.length, 0);
  assert.equal(nativeFramesRelayed(mock).length, 0);
  assert.ok(!exportEventsToTab(mock).some((event) => event.state === 'done'));
});

test('background export: text longer than EXPORT_LIMITS.maxChars is rejected TOO_LONG before touching the host', async () => {
  const sentinel = 'BIMAT_LONG_77';
  const mock = createExportChromeMock();
  const mod = await loadBackground(mock);

  const longText = `${sentinel} ${'xin chào '.repeat(400)}`;
  assert.ok(longText.length > EXPORT_LIMITS.maxChars);
  const response = await startExportViaContent(mock, longText);
  assert.equal(response.ok, false);
  assert.equal(response.code, 'TOO_LONG');
  assert.match(response.error, /quá dài để xuất WAV/u);
  assert.match(response.error, /tối đa 3[.,\s]?000 ký tự/u);

  assert.equal(mock.calls.connectNative.length, 0, 'limit is enforced before opening the native port');
  assert.equal(mock.port.posted.length, 0);
  assert.equal(mock.calls.downloads.length, 0);
  assert.ok(!JSON.stringify(response).includes(sentinel));
  assert.ok(!JSON.stringify(mock.calls.runtimeMessages).includes(sentinel));
});

test('background export: raw text <= maxChars that expands past 3000 via date/time normalization is truncated at a word boundary and still exported', async () => {
  const mock = createExportChromeMock();
  await loadBackground(mock);

  // 260 dates: raw 2859 chars (passes the cheap raw guard) -> prepared ~17k chars.
  const rawText = '17/12/2026 '.repeat(260).trim();
  assert.ok(rawText.length <= EXPORT_LIMITS.maxChars, 'raw text must be under the raw TOO_LONG guard');
  const cleaned = cleanText(rawText, {
    markdown: true,
    emoji: true,
    removeUrls: true,
    removeEmails: true,
    abbreviations: true,
  });
  const prepared = prepareSpeechText(cleaned, {
    dictionary: DEFAULTS.speechDictionary,
    normalizeSpeech: true,
  });
  assert.ok(prepared.length > EXPORT_LIMITS.maxChars, 'normalization must expand the text past the cap');

  const cut = prepared.slice(0, EXPORT_LIMITS.maxChars);
  const boundary = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf('\n'));
  const expected = (boundary > 0 ? cut.slice(0, boundary) : cut).trim();

  const started = await startExportViaContent(mock, rawText);
  assert.deepEqual(started, { ok: true, started: true, tabId: 7 }, 'expanded text must not be rejected TOO_LONG');

  const speak = await waitForSpeakFrame(mock);
  assert.ok(speak.text.length > 0);
  assert.ok(
    speak.text.length <= EXPORT_LIMITS.maxChars,
    `host speak text length ${speak.text.length} must be <= ${EXPORT_LIMITS.maxChars}`,
  );
  assert.equal(speak.text, expected, 'truncated at the last space/newline before the cap');
  assert.equal(speak.text, speak.text.trim(), 'truncated text has no leading/trailing whitespace');
  assert.equal(prepared.slice(0, speak.text.length), speak.text, 'speak text is an exact prefix of prepared text');
  const nextChar = prepared[speak.text.length];
  assert.ok(
    nextChar === undefined || /\s/u.test(nextChar),
    `text must end at a word boundary (next char ${JSON.stringify(nextChar)})`,
  );
  assert.ok(!/\s{2,}/u.test(speak.text), 'no doubled whitespace introduced by truncation');
  assert.match(speak.text, /^ngày mười bảy tháng mười hai năm/u, 'normalised Vietnamese date text was sent');

  // Normal completion still works: frames + done -> blob staging -> one download.
  emitWavFrame(mock, speak.request_id, 0, new Uint8Array([1, 2, 3, 4]));
  mock.emitMessage({ ok: true, request_id: speak.request_id, done: true });
  const download = await waitFor(() => mock.calls.downloads[0], 'download for truncated prepared export');
  assert.match(download.url, /^blob:/u);
  assert.match(download.filename, /^read-aloud-\d{8}-\d{6}\.wav$/u);
  assert.equal(mock.calls.downloads.length, 1);
  const doneEvent = await waitFor(
    () => exportEventsToTab(mock).find((event) => event.state === 'done'),
    'export done event after truncated prepared text',
  );
  assert.equal(doneEvent.filename, download.filename);
  assert.ok(!exportEventsToTab(mock).some((event) => event.code === 'TOO_LONG'));
  assert.ok(!JSON.stringify(exportEventsToTab(mock)).includes('ngày mười bảy'), 'text never appears in export events');
  assert.ok(!nativeFramesRelayed(mock).some((message) => message.frame?.request_id === speak.request_id));
});

test('background export: dictionary expansion past maxChars is truncated at a word boundary instead of TOO_LONG', async () => {
  const rule = {
    find: 'xin chào',
    replace: 'Chào mọi người rất nhiều',
    mode: 'literal',
    wholeWord: true,
    caseSensitive: false,
  };
  const mock = createExportChromeMock({ storage: { speechDictionary: [rule] } });
  const mod = await loadBackground(mock);

  // raw 2879 chars <= cap; dictionary expansion -> ~8000 chars.
  const rawText = 'xin chào '.repeat(320).trim();
  assert.ok(rawText.length <= EXPORT_LIMITS.maxChars);
  const cleaned = cleanText(rawText, {
    markdown: true,
    emoji: true,
    removeUrls: true,
    removeEmails: true,
    abbreviations: true,
  });
  const prepared = prepareSpeechText(cleaned, { dictionary: [rule], normalizeSpeech: true });
  assert.ok(prepared.length > EXPORT_LIMITS.maxChars, 'dictionary expansion must exceed the cap');
  const cut = prepared.slice(0, EXPORT_LIMITS.maxChars);
  const boundary = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf('\n'));
  const expected = (boundary > 0 ? cut.slice(0, boundary) : cut).trim();

  const started = await startExportViaContent(mock, rawText);
  assert.deepEqual(started, { ok: true, started: true, tabId: 7 });
  const speak = await waitForSpeakFrame(mock);
  assert.equal(speak.text, expected);
  assert.ok(speak.text.length <= EXPORT_LIMITS.maxChars);
  assert.equal(speak.text, speak.text.trim());
  assert.equal(prepared.slice(0, speak.text.length), speak.text, 'truncated dictionary text is a prefix');
  assert.equal(prepared[speak.text.length], ' ', 'truncation ends at a word boundary');

  // Abort cleanly so no export timer outlives the test.
  mock.emitMessage({ type: 'pong', protocol: PROTOCOL });
  const stopped = await mod.stopPlaybackAction();
  assert.equal(stopped.ok, true);
  await waitFor(() => exportEventsToTab(mock).some((event) => event.code === 'CANCELLED'), 'CANCELLED event');
});

test('background export: chrome.downloads rejection emits DOWNLOAD_FAILED, never crashes, and a new export can start', async () => {
  const sentinel = 'BIMAT_DOWNLOAD_55';
  const mock = createExportChromeMock({
    storage: { engine: 'native' },
    onDownload: () => {
      throw new Error('disk full');
    },
  });
  const mod = await loadBackground(mock);

  const started = await startExportViaContent(mock, `Xin chào ${sentinel}.`);
  assert.deepEqual(started, { ok: true, started: true, tabId: 7 });
  const speak = await waitForSpeakFrame(mock);
  emitWavFrame(mock, speak.request_id, 0, new Uint8Array([1, 2, 3, 4]));
  mock.emitMessage({ ok: true, request_id: speak.request_id, done: true });

  const failure = await waitFor(
    () => exportEventsToTab(mock).find((event) => event.state === 'error'),
    'export error event after download rejection',
  );
  assert.equal(failure.code, 'DOWNLOAD_FAILED');
  assert.equal(failure.target, TARGET.UI);
  assert.match(failure.error, /Không tải được tệp WAV/u);
  assert.match(failure.error, /disk full/u);
  assert.ok(!JSON.stringify(failure).includes(sentinel), 'download error must not include user text');
  assert.ok(!JSON.stringify(mock.calls.downloads).includes(sentinel));
  // Blob staging succeeded; only chrome.downloads.download rejected the blob: URL.
  const committed = mock.blobs.lastCommitted();
  assert.ok(committed, 'blob staging must complete before chrome.downloads.download is called');
  assert.match(committed.url, /^blob:/u);
  assert.equal(mock.calls.downloads[0].url, committed.url);
  assert.deepEqual(
    blobMessages(mock).map((message) => message.type),
    [EXPORT_MSG.BLOB_START, EXPORT_MSG.BLOB_CHUNK, EXPORT_MSG.BLOB_COMMIT],
  );
  assert.equal(mock.blobs.pending.size, 0, 'the staging buffer is released on commit');
  assert.ok(
    exportEventsToRuntime(mock).some((event) => event.state === 'error' && event.code === 'DOWNLOAD_FAILED'),
    'popup runtime channel must also receive the failure',
  );
  assert.ok(!exportEventsToTab(mock).some((event) => event.state === 'done'));

  // The job was cleared: a second export starts cleanly (then is aborted).
  const second = await startExportViaContent(mock, 'Xin chào lần hai.');
  assert.deepEqual(second, { ok: true, started: true, tabId: 7 });
  const stopped = await mod.stopPlaybackAction();
  assert.equal(stopped.ok, true);
  assert.equal(mock.calls.connectNative.length, 1, 'the existing native port is reused');
});

test('background export: a large WAV is streamed in <= 1.5 MiB base64 chunks and reassembles byte-exact', async () => {
  const mock = createExportChromeMock();
  await loadBackground(mock);

  // Background contract: BLOB_CHUNK_BYTES = 0x180000 (divisible by 3, so each
  // full chunk encodes padding-free to 2,097,152 base64 chars).
  const CHUNK_BYTES = 0x180000;
  const MAX_B64_CHARS = (CHUNK_BYTES / 3) * 4;
  assert.equal(MAX_B64_CHARS, 2_097_152);

  // Three 1.2 MB PCM frames -> 3.6 MB final WAV -> 3 chunks (2 full + tail).
  const pcmParts = [];
  for (let frameIndex = 0; frameIndex < 3; frameIndex += 1) {
    const pcm = new Uint8Array(1_200_000); // even -> 16-bit aligned
    for (let index = 0; index < pcm.length; index += 1) {
      pcm[index] = (index * 17 + frameIndex * 53 + 11) & 0xff;
    }
    pcmParts.push(pcm);
  }
  const expectedPcm = concatBytes(...pcmParts);
  const expectedWav = buildWav(pcmParts);
  assert.ok(expectedWav.length > CHUNK_BYTES * 2, 'fixture must require at least three chunks');

  const started = await startExportViaContent(mock, 'Xin chào.');
  assert.equal(started.ok, true);
  const speak = await waitForSpeakFrame(mock);

  pcmParts.forEach((pcm, seq) => {
    mock.emitMessage({
      ok: true,
      request_id: speak.request_id,
      seq,
      final: seq === pcmParts.length - 1,
      sample_rate: 48000,
      audio_b64: bytesToBase64(buildWav(pcm)),
    });
  });
  mock.emitMessage({ ok: true, request_id: speak.request_id, done: true });

  const download = await waitFor(() => mock.calls.downloads[0], 'large WAV download', 20_000);
  const committed = mock.blobs.lastCommitted();
  assert.ok(committed, 'blob commit happened for the large WAV');
  assert.equal(download.url, committed.url, 'download uses the committed blob: URL');
  assert.match(download.url, /^blob:/u);
  assert.ok(!download.url.startsWith('data:'), 'no data: URL for a multi-MB WAV');
  assert.match(download.filename, /^read-aloud-\d{8}-\d{6}\.wav$/u);

  const blobs = blobMessages(mock);
  assert.equal(blobs[0].type, EXPORT_MSG.BLOB_START);
  assert.equal(blobs.at(-1).type, EXPORT_MSG.BLOB_COMMIT);
  const chunks = blobs.filter((message) => message.type === EXPORT_MSG.BLOB_CHUNK);
  const expectedChunks = Math.ceil(expectedWav.length / CHUNK_BYTES);
  assert.equal(chunks.length, expectedChunks, 'chunk count = ceil(final WAV bytes / 0x180000)');
  assert.ok(chunks.length > 1, 'a large WAV must use more than one BLOB_CHUNK');
  const blobId = blobs[0].id;
  assert.equal(typeof blobId, 'string');
  assert.ok(blobId.length > 0);
  for (const message of blobs) assert.equal(message.id, blobId, 'all blob messages share one id');
  assert.deepEqual(
    chunks.map((chunk) => chunk.index),
    chunks.map((_, index) => index),
    'chunk indexes increment from 0 without gaps',
  );

  const decodedParts = [];
  chunks.forEach((chunk, index) => {
    assert.equal(typeof chunk.bytes_b64, 'string');
    assert.ok(
      chunk.bytes_b64.length <= MAX_B64_CHARS,
      `chunk ${index} base64 length ${chunk.bytes_b64.length} exceeds ${MAX_B64_CHARS}`,
    );
    const decoded = base64ToBytes(chunk.bytes_b64);
    assert.ok(decoded.length <= CHUNK_BYTES, `chunk ${index} decodes to at most ${CHUNK_BYTES} bytes`);
    if (index < chunks.length - 1) {
      assert.equal(decoded.length, CHUNK_BYTES, 'every non-final chunk is exactly BLOB_CHUNK_BYTES');
      assert.equal(chunk.bytes_b64.length, MAX_B64_CHARS, 'full chunk base64 is exactly 2,097,152 chars');
      assert.ok(!chunk.bytes_b64.includes('='), 'full chunks are padding-free (0x180000 divisible by 3)');
    }
    decodedParts.push(decoded);
  });

  const reassembled = concatBytes(...decodedParts);
  assert.equal(reassembled.length, expectedWav.length, 'no missing or duplicated bytes');
  assert.deepEqual(reassembled, expectedWav, 'reassembled chunks equal buildWav([frames]) exactly');
  assert.equal(committed.bytes, expectedWav.length);
  assert.deepEqual(committed.data, expectedWav, 'committed Blob holds the exact final WAV');
  assert.deepEqual(parseWav(reassembled).pcm, expectedPcm, 'PCM order/content preserved');
  assert.equal(mock.blobs.pending.size, 0, 'staging buffer released on commit');
  assert.equal(nativeFramesRelayed(mock).length, 0, 'host frames never reach the offscreen player');
});

test('background export: BLOB_START failure emits DOWNLOAD_FAILED, no download, job cleared, no text leaked', async () => {
  const sentinel = 'BIMAT_BLOB_START_31';
  const mock = createExportChromeMock({
    onRuntimeSend: (message) => {
      if (message?.target === TARGET.OFFSCREEN && message.type === EXPORT_MSG.BLOB_START) {
        return { ok: false, error: 'Bộ đệm WAV đầy.' };
      }
      return undefined;
    },
  });
  const mod = await loadBackground(mock);

  const started = await startExportViaContent(mock, `Xin chào ${sentinel}.`);
  assert.deepEqual(started, { ok: true, started: true, tabId: 7 });
  const speak = await waitForSpeakFrame(mock);
  emitWavFrame(mock, speak.request_id, 0, new Uint8Array([1, 2, 3, 4]));
  mock.emitMessage({ ok: true, request_id: speak.request_id, done: true });

  const failure = await waitFor(
    () => exportEventsToTab(mock).find((event) => event.state === 'error'),
    'DOWNLOAD_FAILED for BLOB_START failure',
  );
  assert.equal(failure.code, 'DOWNLOAD_FAILED');
  assert.equal(failure.target, TARGET.UI);
  assert.match(failure.error, /Không tải được tệp WAV/u);
  assert.match(failure.error, /Bộ đệm WAV đầy\./u);
  assert.ok(!JSON.stringify(failure).includes(sentinel), 'blob error must not include user text');

  assert.equal(mock.calls.downloads.length, 0, 'no chrome.downloads.download after a blob start failure');
  assert.deepEqual(
    blobMessages(mock).map((message) => message.type),
    [EXPORT_MSG.BLOB_START],
    'no BLOB_CHUNK/BLOB_COMMIT is sent after BLOB_START fails',
  );
  assert.equal(mock.blobs.pending.size, 0);
  assert.ok(!exportEventsToTab(mock).some((event) => event.state === 'done'));
  assert.ok(!JSON.stringify(mock.calls.runtimeMessages).includes(sentinel));
  assert.ok(!JSON.stringify(mock.calls.tabMessages).includes(sentinel));
  assert.ok(
    exportEventsToRuntime(mock).some((event) => event.state === 'error' && event.code === 'DOWNLOAD_FAILED'),
    'popup runtime channel also receives the failure',
  );

  // Job cleared: a second export starts cleanly (then is aborted).
  const second = await startExportViaContent(mock, 'Xin chào lần hai.');
  assert.deepEqual(second, { ok: true, started: true, tabId: 7 });
  const stopped = await mod.stopPlaybackAction();
  assert.equal(stopped.ok, true);
});

test('background export: BLOB_CHUNK failure emits DOWNLOAD_FAILED, skips commit/download, job cleared, no text leaked', async () => {
  const sentinel = 'BIMAT_BLOB_CHUNK_47';
  const mock = createExportChromeMock({
    onRuntimeSend: (message) => {
      if (message?.target === TARGET.OFFSCREEN && message.type === EXPORT_MSG.BLOB_CHUNK) {
        return { ok: false, error: 'Bộ đệm WAV đầy.' };
      }
      return undefined;
    },
  });
  const mod = await loadBackground(mock);

  const started = await startExportViaContent(mock, `Xin chào ${sentinel}.`);
  assert.equal(started.ok, true);
  const speak = await waitForSpeakFrame(mock);
  emitWavFrame(mock, speak.request_id, 0, new Uint8Array([1, 2, 3, 4]));
  mock.emitMessage({ ok: true, request_id: speak.request_id, done: true });

  const failure = await waitFor(
    () => exportEventsToTab(mock).find((event) => event.state === 'error'),
    'DOWNLOAD_FAILED for BLOB_CHUNK failure',
  );
  assert.equal(failure.code, 'DOWNLOAD_FAILED');
  assert.match(failure.error, /Không tải được tệp WAV/u);
  assert.match(failure.error, /Bộ đệm WAV đầy\./u);
  assert.ok(!JSON.stringify(failure).includes(sentinel));

  assert.equal(mock.calls.downloads.length, 0, 'no download after a blob chunk failure');
  assert.deepEqual(
    blobMessages(mock).map((message) => message.type),
    [EXPORT_MSG.BLOB_START, EXPORT_MSG.BLOB_CHUNK],
    'commit must not be sent after a chunk failure',
  );
  assert.ok(!exportEventsToTab(mock).some((event) => event.state === 'done'));
  assert.ok(!JSON.stringify(mock.calls.runtimeMessages).includes(sentinel));
  assert.ok(!JSON.stringify(mock.calls.tabMessages).includes(sentinel));

  // Job cleared: a second export starts cleanly (then is aborted).
  const second = await startExportViaContent(mock, 'Xin chào lần hai.');
  assert.deepEqual(second, { ok: true, started: true, tabId: 7 });
  const stopped = await mod.stopPlaybackAction();
  assert.equal(stopped.ok, true);
});

test('background export: host error frame for the export request emits an export error, is not relayed, no download', async () => {
  const sentinel = 'BIMAT_HOSTERR_11';
  const mock = createExportChromeMock();
  const mod = await loadBackground(mock);

  const started = await startExportViaContent(mock, `Xin chào ${sentinel}.`);
  assert.equal(started.ok, true);
  const speak = await waitForSpeakFrame(mock);

  mock.emitMessage({
    ok: false,
    request_id: speak.request_id,
    error: { code: 'MODEL_MISSING', message: 'Model chưa cài' },
  });

  const failure = await waitFor(
    () => exportEventsToTab(mock).find((event) => event.state === 'error'),
    'export error event for host error frame',
  );
  assert.equal(failure.code, 'MODEL_MISSING');
  assert.equal(failure.error, 'Model chưa cài');
  assert.ok(!failure.error.includes(sentinel));

  assert.equal(mock.calls.downloads.length, 0);
  assert.equal(nativeFramesRelayed(mock).length, 0, 'host error frame for export must not reach offscreen');
  assert.ok(!mock.port.posted.some((frame) => frame.type === 'stop'), 'host error does not need a host stop');
  assert.ok(!exportEventsToTab(mock).some((event) => event.state === 'done'));
});

test('background export: done with no audio frames emits NO_AUDIO and downloads nothing', async () => {
  const mock = createExportChromeMock();
  const mod = await loadBackground(mock);

  const started = await startExportViaContent(mock, 'Xin chào.');
  assert.equal(started.ok, true);
  const speak = await waitForSpeakFrame(mock);

  mock.emitMessage({ ok: true, request_id: speak.request_id, done: true });

  const failure = await waitFor(
    () => exportEventsToTab(mock).find((event) => event.state === 'error'),
    'NO_AUDIO export error',
  );
  assert.equal(failure.code, 'NO_AUDIO');
  assert.match(failure.error, /Không nhận được dữ liệu audio/u);
  assert.equal(mock.calls.downloads.length, 0);
  assert.equal(nativeFramesRelayed(mock).length, 0);
});

test('background export: invalid WAV frame (bad base64 or non-WAV) emits BAD_FRAME and posts a host stop', async () => {
  const mock = createExportChromeMock();
  const mod = await loadBackground(mock);

  // Case 1: invalid base64.
  const first = await startExportViaContent(mock, 'Xin chào lần một.');
  assert.equal(first.ok, true);
  const speak1 = await waitForSpeakFrame(mock);
  mock.emitMessage({
    ok: true,
    request_id: speak1.request_id,
    seq: 0,
    final: true,
    audio_b64: '@@@not-base64@@@',
  });

  const failure1 = await waitFor(
    () => exportEventsToTab(mock).find((event) => event.code === 'BAD_FRAME'),
    'BAD_FRAME for invalid base64',
  );
  assert.equal(failure1.state, 'error');
  assert.equal(failure1.error, 'Dữ liệu WAV từ host không hợp lệ.');
  const stop1 = mock.port.posted.find(
    (frame) => frame.type === 'stop' && frame.request_id === speak1.request_id,
  );
  assert.ok(stop1, 'BAD_FRAME must post a stop for the export request id to free the host slot');
  assert.equal(mock.calls.downloads.length, 0);
  assert.equal(nativeFramesRelayed(mock).length, 0);

  // Case 2: valid base64 of non-WAV bytes (no RIFF header).
  const second = await startExportViaContent(mock, 'Xin chào lần hai.');
  assert.equal(second.ok, true);
  const speak2 = await waitForSpeakFrame(mock, (frame) => frame.request_id !== speak1.request_id);
  mock.emitMessage({
    ok: true,
    request_id: speak2.request_id,
    seq: 0,
    final: true,
    audio_b64: bytesToBase64(new TextEncoder().encode('definitely not a RIFF/WAVE file')),
  });

  const failure2 = await waitFor(
    () => exportEventsToTab(mock).filter((event) => event.code === 'BAD_FRAME')[1],
    'BAD_FRAME for non-WAV bytes',
  );
  assert.equal(failure2.state, 'error');
  assert.equal(failure2.error, 'Dữ liệu WAV từ host không hợp lệ.');
  assert.ok(
    mock.port.posted.some((frame) => frame.type === 'stop' && frame.request_id === speak2.request_id),
    'non-WAV frame must also stop the host export job',
  );
  assert.equal(mock.calls.downloads.length, 0);
  assert.equal(nativeFramesRelayed(mock).length, 0);
});

test('background export: a new MSG.NATIVE_SPEAK supersedes a running export (SUPERSEDED) and posts the new speak', async () => {
  const mock = createExportChromeMock();
  const mod = await loadBackground(mock);

  const started = await startExportViaContent(mock, 'Xuất đoạn này.');
  assert.equal(started.ok, true);
  const exportSpeak = await waitForSpeakFrame(mock);
  const exportRequestId = exportSpeak.request_id;

  const readResponse = await dispatchRuntimeMessage(
    mock,
    {
      target: TARGET.BACKGROUND,
      type: MSG.NATIVE_SPEAK,
      text: 'Đọc tiếp.',
      request_id: 'read-1',
    },
    EXTENSION_SENDER,
  );
  assert.deepEqual(readResponse, { ok: true });

  const failure = await waitFor(
    () => exportEventsToTab(mock).find((event) => event.state === 'error'),
    'SUPERSEDED export error',
  );
  assert.equal(failure.code, 'SUPERSEDED');
  assert.equal(failure.error, 'Đã hủy xuất WAV vì có lệnh đọc mới.');

  const speaks = mock.port.posted.filter((frame) => frame.type === 'speak');
  assert.equal(speaks.length, 2, 'export speak + new read speak');
  assert.ok(speaks.some((frame) => frame.request_id === 'read-1' && frame.text === 'Đọc tiếp.'));
  assert.ok(!mock.port.posted.some((frame) => frame.type === 'stop'), 'supersede does not post a host stop');

  // The old export frames no longer feed the (cancelled) job: no download/done.
  mock.emitMessage({
    ok: true,
    request_id: exportRequestId,
    seq: 0,
    audio_b64: bytesToBase64(buildWav(new Uint8Array([1, 2, 3, 4]))),
  });
  mock.emitMessage({ ok: true, request_id: exportRequestId, done: true });
  await sleep(15);
  assert.equal(mock.calls.downloads.length, 0, 'late frames for a superseded export must not download');
  assert.ok(!exportEventsToTab(mock).some((event) => event.state === 'done'));
});

test('background export: starting an export stops active playback with skipNativeStop + notice toast; no NATIVE_STOP', async () => {
  const mock = createExportChromeMock({
    offscreenExists: true,
    onRuntimeSend: (message) => {
      if (message?.target === TARGET.OFFSCREEN && message.type === MSG.STATUS) {
        return { ok: true, active: { state: 'playing', tabId: 7, engine: 'native' } };
      }
      // Everything else (STOP, blob staging) falls through to the mock default.
      return undefined;
    },
  });
  const mod = await loadBackground(mock);

  const started = await startExportViaContent(mock, 'Xin chào.');
  assert.deepEqual(started, { ok: true, started: true, tabId: 7 });

  const stopMessage = mock.calls.runtimeMessages.find(
    (message) => message?.target === TARGET.OFFSCREEN && message.type === MSG.STOP,
  );
  assert.ok(stopMessage, 'must ask the offscreen document to stop active playback');
  assert.equal(stopMessage.skipNativeStop, true, 'stop-for-export must skip NATIVE_STOP');
  assert.ok(
    !mock.calls.runtimeMessages.some((message) => message?.type === MSG.NATIVE_STOP),
    'stop-for-export must not send NATIVE_STOP to the offscreen document',
  );
  assert.ok(
    !mock.port.posted.some((frame) => frame.type === 'stop'),
    'stop-for-export must not post a host stop that would cancel the export speak',
  );

  const toast = mock.calls.tabMessages.find(
    (entry) =>
      entry.tabId === 7 &&
      entry.message?.target === TARGET.UI &&
      entry.message?.type === 'toast' &&
      entry.message?.message === 'Đã dừng đọc để xuất tệp WAV.',
  );
  assert.ok(toast, 'must show the "stopped reading to export" toast in the tab');
  assert.equal(toast.message.duration, 3500);

  // Finish the export normally (clears the export timer).
  const speak = await waitForSpeakFrame(mock);
  emitWavFrame(mock, speak.request_id, 0, new Uint8Array([1, 2, 3, 4]));
  mock.emitMessage({ ok: true, request_id: speak.request_id, done: true });
  const download = await waitFor(() => mock.calls.downloads[0], 'download after playback was stopped');
  assert.match(download.filename, /^read-aloud-\d{8}-\d{6}\.wav$/u);
  assert.match(download.url, /^blob:chrome-extension:\/\/test-extension-id\/wav-\d+$/u);
  assert.equal(download.url, mock.blobs.lastCommitted().url);
  assert.deepEqual(
    blobMessages(mock).map((message) => message.type),
    [EXPORT_MSG.BLOB_START, EXPORT_MSG.BLOB_CHUNK, EXPORT_MSG.BLOB_COMMIT],
    'blob staging still works when playback was active (STATUS/STOP custom handler)',
  );
  await waitFor(
    () => exportEventsToTab(mock).find((event) => event.state === 'done'),
    'export done event',
  );
});

test('background export: stopPlaybackAction and MSG.NATIVE_STOP cancel a running export (CANCELLED) and stop the host', async () => {
  const mock = createExportChromeMock();
  const mod = await loadBackground(mock);

  // stopPlaybackAction (Dừng đọc shortcut/menu) cancels the export.
  const first = await startExportViaContent(mock, 'Xin chào lần một.');
  assert.equal(first.ok, true);
  const speak1 = await waitForSpeakFrame(mock);
  mock.emitMessage({ type: 'pong', protocol: PROTOCOL }); // clear the port ping watchdog
  const stopped = await mod.stopPlaybackAction();
  assert.equal(stopped.ok, true);

  const failure1 = await waitFor(
    () => exportEventsToTab(mock).find((event) => event.code === 'CANCELLED'),
    'CANCELLED event from stopPlaybackAction',
  );
  assert.equal(failure1.state, 'error');
  assert.equal(failure1.error, 'Đã hủy xuất WAV.');
  assert.ok(
    mock.port.posted.some((frame) => frame.type === 'stop' && frame.request_id === speak1.request_id),
    'stopPlaybackAction must post a stop for the export request id',
  );

  // NATIVE_STOP from an extension page cancels the export too.
  const second = await startExportViaContent(mock, 'Xin chào lần hai.');
  assert.equal(second.ok, true);
  const speak2 = await waitForSpeakFrame(mock, (frame) => frame.request_id !== speak1.request_id);
  assert.notEqual(speak2.request_id, speak1.request_id);
  const stopResponse = await dispatchRuntimeMessage(
    mock,
    { target: TARGET.BACKGROUND, type: MSG.NATIVE_STOP, request_id: 'stop-x' },
    EXTENSION_SENDER,
  );
  assert.deepEqual(stopResponse, { ok: true });

  const failure2 = await waitFor(
    () => exportEventsToTab(mock).filter((event) => event.code === 'CANCELLED')[1],
    'CANCELLED event from NATIVE_STOP',
  );
  assert.equal(failure2.state, 'error');
  assert.ok(mock.port.posted.some((frame) => frame.type === 'stop' && frame.request_id === 'stop-x'));

  assert.equal(mock.calls.downloads.length, 0);
  assert.ok(!exportEventsToTab(mock).some((event) => event.state === 'done'));
});

test('background export: sender trust - only content scripts (sender.tab) and extension pages may start an export', async () => {
  const mock = createExportChromeMock();
  const mod = await loadBackground(mock);

  const untrustedSenders = [
    // No tab, no extension identity.
    {},
    // Wrong extension id.
    { id: 'someone-else', url: 'chrome-extension://test-extension-id/popup.html' },
    // Right id but outside this extension's origin.
    { id: 'test-extension-id', url: 'chrome-extension://other-extension-id/popup.html' },
  ];
  for (const sender of untrustedSenders) {
    const response = await startExportViaContent(mock, 'Xin chào.', sender);
    assert.deepEqual(response, { ok: false, error: 'forbidden' });
  }
  assert.equal(mock.calls.connectNative.length, 0, 'untrusted senders must not open the native host');
  assert.equal(mock.calls.downloads.length, 0);

  // An extension page (popup/options) is trusted too.
  const started = await startExportViaContent(mock, 'Xin chào.', EXTENSION_SENDER);
  assert.deepEqual(started, { ok: true, started: true, tabId: null });
  await waitForSpeakFrame(mock);
  mock.emitMessage({ type: 'pong', protocol: PROTOCOL }); // clear the port ping watchdog
  // Clean up the running job so no export timer outlives the test.
  const stopped = await mod.stopPlaybackAction();
  assert.equal(stopped.ok, true);
});

// ---------------------------------------------------------------------------
// 6. static pins: content.js, popup, manifest, README, offscreen
// ---------------------------------------------------------------------------

const sliceBetween = (source, startMarker, endMarker, label) => {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `${label}: missing start marker ${JSON.stringify(startMarker)}`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, `${label}: missing end marker ${JSON.stringify(endMarker)}`);
  return source.slice(start, end).trim();
};

test('content.js WAV export: literal cap matches constants, command actions, runtime event, top-frame guard, no console', () => {
  const source = read('content.js');

  // EXPORT_MAX_CHARS literal must equal EXPORT_LIMITS.maxChars (content scripts cannot import).
  const literal = source.match(/\bEXPORT_MAX_CHARS\s*=\s*([0-9][0-9_]*)\s*;/u);
  assert.ok(literal, 'content.js must define an EXPORT_MAX_CHARS literal');
  assert.equal(Number(literal[1].replace(/_/gu, '')), EXPORT_LIMITS.maxChars);
  assert.equal(EXPORT_LIMITS.maxChars, 3000);

  // Message type literal matches EXPORT_MSG.START.
  assert.match(source, /type:\s*'tts\/export'/u, "content.js must send type 'tts/export'");
  assert.equal(EXPORT_MSG.START, 'tts/export');
  assert.match(source, /target:\s*'background'/u, "exportWav must target 'background'");

  // Both command actions exist.
  assert.match(source, /action\s*===\s*'export-selection'/u);
  assert.match(source, /action\s*===\s*'export-page'/u);

  // export-page must be top-frame only (iframes stay quiet).
  assert.match(
    source,
    /action\s*===\s*'export-page'\s*\)\s*\{[\s\S]{0,400}?window\.top\s*!==\s*window[\s\S]{0,40}?return/u,
    'export-page must return early in non-top frames',
  );
  assert.match(source, /extractMainContent\s*\(\s*document\s*\)/u, 'export-page reuses extractMainContent(document)');

  // Required toast copy.
  for (const toast of [
    'Chưa có đoạn văn bản nào được chọn.',
    'Đang tạo tệp WAV…',
    'Không xuất được tệp WAV.',
    'Không tìm thấy nội dung chính để xuất WAV.',
    'Đã tải tệp WAV:',
    'Không đọc được nội dung trang:',
    'Nội dung trang dài hơn 3.000 ký tự - chỉ xuất WAV phần đầu.',
  ]) {
    assert.ok(source.includes(toast), `content.js must contain toast copy ${JSON.stringify(toast)}`);
  }
  assert.match(source, /message\.type\s*===\s*'export'/u, "content.js must handle background export events");
  assert.match(source, /message\.state\s*===\s*'done'/u);
  assert.match(source, /message\.state\s*===\s*'error'/u);
  assert.match(source, /Đã tải tệp WAV: \$\{message\.filename\}/u, 'done toast names the safe filename');

  // Privacy: no logging at all in the content script.
  assert.doesNotMatch(source, /\bconsole\s*\./u, 'content.js must not log');
  assert.doesNotMatch(source, /showToast\([^)]*message\.text/u, 'export toasts must not echo user text');
});

test('content.js limitExportText (evaluated in isolation): normalises, trims and cuts at a word boundary', () => {
  const source = read('content.js');
  const fnSource = sliceBetween(
    source,
    'function limitExportText(text) {',
    '// Ask the background to synthesize',
    'limitExportText',
  );
  const limitExportText = new Function(
    'EXPORT_MAX_CHARS',
    `${fnSource}; return limitExportText;`,
  )(EXPORT_LIMITS.maxChars);

  // Normalisation: NBSP -> space, CRLF/CR -> LF, space runs collapse, blank lines collapse, trim.
  assert.equal(
    limitExportText('  Xin chào,\u00a0bạn.\r\nDòng hai?  \n\n\nĐoạn ba!\tCuối…  ').text,
    'Xin chào, bạn.\nDòng hai?\nĐoạn ba! Cuối…',
  );
  assert.equal(limitExportText('Xin chào,\u00a0bạn.\r\nDòng hai?  \n\n\nĐoạn ba!\tCuối…  ').truncated, false);

  // Short text is returned as-is (normalised) and not marked truncated.
  assert.deepEqual(limitExportText('Xin chào.'), { text: 'Xin chào.', truncated: false });
  assert.deepEqual(limitExportText(''), { text: '', truncated: false });
  assert.deepEqual(limitExportText(null), { text: '', truncated: false });
  assert.deepEqual(limitExportText(undefined), { text: '', truncated: false });
  assert.deepEqual(limitExportText('   \n\t  '), { text: '', truncated: false });

  // Exact cap is not truncated; one char over is truncated.
  const exact = 'a'.repeat(EXPORT_LIMITS.maxChars);
  assert.deepEqual(limitExportText(exact), { text: exact, truncated: false });
  const over = limitExportText('a'.repeat(EXPORT_LIMITS.maxChars + 1));
  assert.equal(over.truncated, true);
  assert.equal(over.text.length, EXPORT_LIMITS.maxChars);
  assert.equal(over.text, 'a'.repeat(EXPORT_LIMITS.maxChars));

  // A single long word is cut at the hard cap (no space to break on).
  const singleWord = limitExportText('x'.repeat(3500));
  assert.equal(singleWord.truncated, true);
  assert.equal(singleWord.text.length, 3000);

  // Multi-word text is cut at the last space before the cap and trimmed.
  const words = limitExportText('alpha '.repeat(600));
  assert.equal(words.truncated, true);
  assert.ok(words.text.length <= EXPORT_LIMITS.maxChars);
  assert.ok(words.text.length > 0);
  assert.equal(words.text, words.text.trim());
  assert.ok('alpha '.repeat(600).startsWith(words.text), 'truncated text is a prefix of the normalised input');
  for (const token of words.text.split(' ')) assert.equal(token, 'alpha', 'no word is cut in half');

  // A forced split right before a space still yields a clean word list.
  const complex = limitExportText(`${'từ '.repeat(1200)}`);
  assert.equal(complex.truncated, true);
  assert.ok(complex.text.length <= EXPORT_LIMITS.maxChars);
  for (const token of complex.text.split(' ')) assert.equal(token, 'từ');
});

test('content.js exportWav (evaluated in isolation): sends tts/export to background and shows the right toasts', async () => {
  const source = read('content.js');
  const fnSource = sliceBetween(
    source,
    'async function exportWav(text) {',
    'function selectionPresence()',
    'exportWav',
  );

  const sent = [];
  const toasts = [];
  let response = { ok: true, started: true };
  let failure = null;
  const fakeChrome = {
    runtime: {
      sendMessage: async (message) => {
        sent.push(message);
        if (failure) throw failure;
        return response;
      },
    },
  };
  const exportWav = new Function(
    'chrome',
    'showToast',
    `${fnSource}; return exportWav;`,
  )(fakeChrome, (message, duration) => toasts.push({ message, duration }));

  // Success: trimmed text, tts/export to background, "creating" toast.
  await exportWav('  Xin chào  ');
  assert.deepEqual(sent, [{ target: 'background', type: 'tts/export', text: 'Xin chào' }]);
  assert.deepEqual(toasts, [{ message: 'Đang tạo tệp WAV…', duration: 2500 }]);

  // Empty/whitespace text: nothing sent, no toast.
  sent.length = 0;
  toasts.length = 0;
  await exportWav('   ');
  await exportWav(null);
  await exportWav(undefined);
  assert.equal(sent.length, 0);
  assert.equal(toasts.length, 0);

  // Background refusal: show its error (no hardcoded fallback when error exists).
  response = { ok: false, code: 'SYSTEM_ENGINE', error: 'Giọng hệ điều hành không xuất được tệp WAV.' };
  await exportWav('Xin chào.');
  assert.deepEqual(toasts.at(-1), {
    message: 'Giọng hệ điều hành không xuất được tệp WAV.',
    duration: 6000,
  });

  // Refusal without an error string: generic fallback.
  response = { ok: false, code: 'UNKNOWN' };
  await exportWav('Xin chào.');
  assert.deepEqual(toasts.at(-1), { message: 'Không xuất được tệp WAV.', duration: 6000 });

  // Transport failure: connection toast including the error message.
  failure = new Error('connection lost');
  await exportWav('Xin chào.');
  assert.deepEqual(toasts.at(-1), {
    message: 'Không kết nối được extension: connection lost',
    duration: 5000,
  });

  // The evaluated source itself must not log.
  assert.doesNotMatch(fnSource, /\bconsole\s*\./u);
});

test('popup.html/js: export page button, label, hint, command action frame 0 and readable-state disable', () => {
  const html = read('popup.html');
  const js = read('popup.js');

  assert.match(
    html,
    /<button[^>]*id=["']exportPageButton["'][^>]*>\s*Tải WAV trang này\s*<\/button>/u,
    'popup.html must have a #exportPageButton labelled "Tải WAV trang này"',
  );
  assert.ok(html.includes('Tải audio (.wav)'), 'popup menu hint must list "Tải audio (.wav)"');
  assert.match(html, /48 kHz\/16-bit\/mono/u, 'popup must state the WAV format');
  assert.match(html, /native host VieNeu/iu, 'popup must say the native host is required');
  assert.match(html, /giọng hệ điều hành không xuất được tệp/iu, 'popup must say the OS voice cannot export');

  assert.match(js, /\$\('exportPageButton'\)/u, 'popup.js must look up #exportPageButton');
  assert.match(js, /function\s+sendExportPageCommand\s*\(/u, 'popup.js must define sendExportPageCommand');
  assert.match(
    js,
    /action:\s*'export-page'/u,
    "popup.js must send the 'export-page' command action",
  );
  assert.match(js, /frameId:\s*0/u, 'popup.js must target frame 0 (top frame)');
  assert.match(
    js,
    /exportPageButton\.disabled\s*=\s*!readable/u,
    'popup.js must disable exportPageButton with the page read state',
  );
  assert.match(js, /exportPageButton\.addEventListener\(\s*'click'/u, 'popup.js must wire the click handler');
  assert.match(js, /message\.type\s*===\s*'export'/u, 'popup.js must handle export events');
  assert.match(js, /message\.state\s*===\s*'done'/u);
  assert.match(js, /message\.state\s*===\s*'error'/u);
  assert.match(js, /Đã tải tệp WAV: \$\{message\.filename\}/u, 'popup.js done message names the safe filename');
  assert.doesNotMatch(js, /\bconsole\s*\./u, 'popup.js must not log');
  assert.doesNotMatch(html, /\bconsole\s*\./u);
});

test('manifest.json requests downloads for WAV export (and nothing extra)', () => {
  const manifest = readJson('manifest.json');
  assert.ok(manifest.permissions.includes('downloads'), 'downloads permission is required by chrome.downloads');
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ['clipboardRead', 'contextMenus', 'downloads', 'nativeMessaging', 'offscreen', 'storage'],
    'exactly six permissions, downloads added by TEXT2SPEAK-19',
  );
  for (const forbidden of ['activeTab', 'tabs', 'scripting', 'unlimitedStorage', 'webRequest', 'webRequestBlocking']) {
    assert.ok(!manifest.permissions.includes(forbidden), `${forbidden} must not be requested`);
  }
  // No new host permissions / commands for export.
  assert.deepEqual(Object.keys(manifest.commands).sort(), [
    'read-selection',
    'stop',
    'toggle-pause',
  ]);
});

test('offscreen.js: MSG.STOP forwards skipNativeStop and cancelActive only sends NATIVE_STOP when not skipped', () => {
  const source = read('offscreen.js');

  assert.match(
    source,
    /function\s+cancelActive\s*\(\s*\{\s*silent\s*=\s*false\s*,\s*skipNativeStop\s*=\s*false\s*\}\s*=\s*\{\s*\}\s*\)/u,
    'cancelActive must accept { silent, skipNativeStop }',
  );
  assert.match(
    source,
    /if\s*\(\s*active\.engine\s*===\s*'native'\s*&&\s*!skipNativeStop\s*\)/u,
    'NATIVE_STOP must only be sent when skipNativeStop is false',
  );

  // The cleanup section still stops every engine regardless of skipNativeStop.
  const cleanup = sliceBetween(source, 'function cancelActive', 'function newPlayer', 'cancelActive');
  assert.match(cleanup, /active\.engine\s*===\s*'native'\s*&&\s*!skipNativeStop/u);
  assert.match(cleanup, /active\.speaker\.stop\s*\(\s*\)/u);
  assert.match(cleanup, /player\.stop\s*\(\s*\)/u);
  assert.match(cleanup, /speechSynthesis\s*\.\s*cancel\s*\(\s*\)/u);

  // MSG.STOP handler passes message.skipNativeStop === true through.
  assert.match(
    source,
    /cancelActive\(\s*\{\s*skipNativeStop:\s*message\.skipNativeStop\s*===\s*true\s*\}\s*\)/u,
    'MSG.STOP must forward skipNativeStop to cancelActive',
  );
  assert.match(
    source,
    /if\s*\(\s*message\.tabId\s*==\s*null\s*\|\|\s*activeTab\s*==\s*null\s*\|\|\s*activeTab\s*===\s*message\.tabId\s*\)\s*\{[\s\S]{0,160}?cancelActive\(\s*\{\s*skipNativeStop:\s*message\.skipNativeStop\s*===\s*true\s*\}\s*\);\s*\}\s*sendResponse\(\s*\{\s*ok:\s*true\s*\}\s*\)/u,
    'skipNativeStop is forwarded on the guarded MSG.STOP branch',
  );
});

// ---------------------------------------------------------------------------
// 7. offscreen.js WAV Blob staging helpers (executed in isolation)
// ---------------------------------------------------------------------------

function makeFakeUrl() {
  const created = [];
  const revoked = [];
  let seq = 0;
  return {
    created,
    revoked,
    url: {
      createObjectURL(blob) {
        created.push(blob);
        seq += 1;
        return `blob:test/wav-${seq}`;
      },
      revokeObjectURL(value) {
        revoked.push(value);
      },
    },
  };
}

function makeFakeTimers() {
  const timers = [];
  const setTimeoutImpl = (callback, ms) => {
    const timer = {
      callback,
      ms,
      unrefCalled: false,
      unref() {
        timer.unrefCalled = true;
        return timer;
      },
    };
    timers.push(timer);
    return timer;
  };
  return { timers, setTimeoutImpl };
}

function loadBlobHelpers({ BlobImpl = globalThis.Blob, urlImpl, setTimeoutImpl = setTimeout } = {}) {
  const source = read('offscreen.js');
  const block = sliceBetween(
    source,
    'const exportBlobs = new Map();',
    '// MV3 offscreen documents get only',
    'offscreen blob staging helpers',
  );
  const factory = new Function(
    'base64ToBytes',
    'WAV_MIME',
    'Blob',
    'URL',
    'setTimeout',
    `${block}\nreturn { exportBlobs, BLOB_URL_TTL_MS, BLOB_MAX_ENTRIES, exportBlobId, startExportBlob, appendExportBlobChunk, commitExportBlob };`,
  );
  return factory(base64ToBytes, WAV_MIME, BlobImpl, urlImpl, setTimeoutImpl);
}

test('offscreen blob staging: startExportBlob validates id, duplicates, capacity and invalid stores without echoing input', () => {
  const fakeUrl = makeFakeUrl();
  const helpers = loadBlobHelpers({ urlImpl: fakeUrl.url });

  assert.equal(helpers.BLOB_MAX_ENTRIES, 4);
  assert.equal(helpers.BLOB_URL_TTL_MS, 60_000);

  // Missing / blank / non-string id.
  for (const bad of [null, undefined, {}, { id: '' }, { id: '   ' }, { id: 123 }, { id: null }]) {
    assert.deepEqual(helpers.startExportBlob(bad), { ok: false, error: 'Thiếu mã bộ đệm WAV.' });
  }

  // Invalid store (defensive) -> error, no crash.
  assert.deepEqual(helpers.startExportBlob({ id: 'ok' }, null), {
    ok: false,
    error: 'Bộ đệm WAV không khả dụng.',
  });
  assert.deepEqual(helpers.startExportBlob({ id: 'ok' }, {}), {
    ok: false,
    error: 'Bộ đệm WAV không khả dụng.',
  });

  // Id is trimmed; the entry starts empty.
  assert.deepEqual(helpers.startExportBlob({ id: '  buf-1  ' }), { ok: true });
  assert.equal(helpers.exportBlobs.has('buf-1'), true);
  assert.deepEqual(helpers.exportBlobs.get('buf-1'), { parts: [], bytes: 0 });

  // Duplicate id is rejected and the existing entry is kept.
  assert.deepEqual(helpers.startExportBlob({ id: 'buf-1' }), {
    ok: false,
    error: 'Bộ đệm WAV đã tồn tại.',
  });

  // Capacity: 4 open buffers allowed, the 5th is rejected.
  for (const id of ['buf-2', 'buf-3', 'buf-4']) {
    assert.deepEqual(helpers.startExportBlob({ id }), { ok: true });
  }
  assert.equal(helpers.exportBlobs.size, 4);
  assert.deepEqual(helpers.startExportBlob({ id: 'buf-5' }), {
    ok: false,
    error: 'Quá nhiều bộ đệm WAV đang mở.',
  });
  assert.equal(helpers.exportBlobs.size, 4);
  assert.equal(helpers.exportBlobs.has('buf-5'), false);

  // Freeing a slot (e.g. a commit deleting its entry) lets a new buffer open.
  helpers.exportBlobs.delete('buf-4');
  assert.equal(helpers.exportBlobs.size, 3);

  // Error messages never echo the supplied id (privacy rule).
  const sentinelId = 'BIMAT_ID_XYZ';
  assert.deepEqual(helpers.startExportBlob({ id: sentinelId }), {
    ok: true,
  });
  const duplicate = helpers.startExportBlob({ id: sentinelId });
  assert.equal(duplicate.ok, false);
  assert.ok(!JSON.stringify(duplicate).includes(sentinelId));
});

test('offscreen blob staging: appendExportBlobChunk decodes base64 in order and rejects unknown id / bad base64', () => {
  const helpers = loadBlobHelpers({ urlImpl: makeFakeUrl().url });

  // Unknown / missing id.
  for (const bad of [null, {}, { id: '' }, { id: 'nope', bytes_b64: 'AQID' }]) {
    assert.deepEqual(helpers.appendExportBlobChunk(bad), {
      ok: false,
      error: 'Không tìm thấy bộ đệm WAV.',
    });
  }

  assert.deepEqual(helpers.startExportBlob({ id: 'x' }), { ok: true });

  const first = new Uint8Array([1, 2, 3]);
  const second = new Uint8Array([4, 5, 6, 7]);
  assert.deepEqual(
    helpers.appendExportBlobChunk({ id: 'x', bytes_b64: bytesToBase64(first) }),
    { ok: true, bytes: 3 },
  );
  assert.deepEqual(
    helpers.appendExportBlobChunk({ id: '  x  ', bytes_b64: bytesToBase64(second) }),
    { ok: true, bytes: 7 },
    'id is trimmed like start',
  );
  const entry = helpers.exportBlobs.get('x');
  assert.equal(entry.parts.length, 2);
  assert.equal(entry.bytes, 7);

  // Invalid base64 is rejected without crashing and without touching the buffer.
  for (const bad of ['***', '@@@not-base64@@@']) {
    assert.deepEqual(
      helpers.appendExportBlobChunk({ id: 'x', bytes_b64: bad }),
      { ok: false, error: 'Dữ liệu WAV không hợp lệ.' },
    );
  }
  assert.equal(entry.parts.length, 2, 'invalid chunks are not appended');
  assert.equal(entry.bytes, 7);
  assert.ok(!JSON.stringify(entry).includes('not-base64'));

  // The buffer still accepts a valid chunk after the errors.
  assert.deepEqual(
    helpers.appendExportBlobChunk({ id: 'x', bytes_b64: bytesToBase64(new Uint8Array([8])) }),
    { ok: true, bytes: 8 },
  );
  assert.equal(entry.parts.length, 3);

  // Unknown id after errors still fails.
  assert.deepEqual(helpers.appendExportBlobChunk({ id: 'missing', bytes_b64: 'AQID' }), {
    ok: false,
    error: 'Không tìm thấy bộ đệm WAV.',
  });
});

test('offscreen blob staging: commitExportBlob builds an audio/wav Blob, returns blob URL, deletes entry and revokes after TTL', async () => {
  const fakeUrl = makeFakeUrl();
  const timers = makeFakeTimers();
  const helpers = loadBlobHelpers({ urlImpl: fakeUrl.url, setTimeoutImpl: timers.setTimeoutImpl });

  // Unknown id.
  assert.deepEqual(helpers.commitExportBlob({ id: 'nope' }), {
    ok: false,
    error: 'Không tìm thấy bộ đệm WAV.',
  });
  assert.equal(fakeUrl.created.length, 0);

  // Empty buffer: error, entry is released, no Blob/URL.
  assert.deepEqual(helpers.startExportBlob({ id: 'empty' }), { ok: true });
  assert.deepEqual(helpers.commitExportBlob({ id: 'empty' }), {
    ok: false,
    error: 'Không có dữ liệu WAV để tạo tệp.',
  });
  assert.equal(helpers.exportBlobs.has('empty'), false);
  assert.equal(fakeUrl.created.length, 0);

  // Valid: three chunks in order -> one Blob with the exact concatenated bytes.
  assert.deepEqual(helpers.startExportBlob({ id: 'b1' }), { ok: true });
  const chunks = [
    new Uint8Array([1, 2, 3]),
    new Uint8Array([4, 5, 6, 7]),
    new Uint8Array([8, 9]),
  ];
  for (const chunk of chunks) {
    const appended = helpers.appendExportBlobChunk({ id: 'b1', bytes_b64: bytesToBase64(chunk) });
    assert.equal(appended.ok, true);
  }
  const result = helpers.commitExportBlob({ id: '  b1  ' });
  assert.deepEqual(result, { ok: true, url: 'blob:test/wav-1', bytes: 9 });
  assert.equal(helpers.exportBlobs.has('b1'), false, 'commit deletes the staging entry');

  assert.equal(fakeUrl.created.length, 1, 'URL.createObjectURL called exactly once');
  const blob = fakeUrl.created[0];
  assert.ok(blob instanceof Blob, 'commit builds a real Blob');
  assert.equal(blob.type, 'audio/wav', 'Blob type is WAV_MIME');
  assert.equal(blob.size, 9);
  const data = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual(data, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), 'chunks concatenated in order');

  // Revoke timestamp: scheduled after BLOB_URL_TTL_MS (60 s), unref'd so a
  // service worker/offscreen teardown never hangs on the timer.
  assert.equal(timers.timers.length, 1);
  const timer = timers.timers[0];
  assert.equal(timer.ms, 60_000);
  assert.equal(timer.ms, helpers.BLOB_URL_TTL_MS);
  assert.equal(timer.unrefCalled, true, 'timer?.unref?.() keeps the timer from holding the document');
  assert.deepEqual(fakeUrl.revoked, [], 'URL is not revoked before the TTL');
  timer.callback();
  assert.deepEqual(fakeUrl.revoked, ['blob:test/wav-1'], 'URL.revokeObjectURL(url) runs after the TTL');

  // Second commit of the same id fails and does not create another URL.
  assert.deepEqual(helpers.commitExportBlob({ id: 'b1' }), {
    ok: false,
    error: 'Không tìm thấy bộ đệm WAV.',
  });
  assert.equal(fakeUrl.created.length, 1);

  // Blob construction failure is caught and never throws.
  const brokenUrl = makeFakeUrl();
  const broken = loadBlobHelpers({
    urlImpl: brokenUrl.url,
    BlobImpl: class {
      constructor() {
        throw new Error('blob boom');
      }
    },
  });
  assert.deepEqual(broken.startExportBlob({ id: 'bad' }), { ok: true });
  assert.equal(
    broken.appendExportBlobChunk({ id: 'bad', bytes_b64: bytesToBase64(new Uint8Array([1, 2])) }).ok,
    true,
  );
  assert.deepEqual(broken.commitExportBlob({ id: 'bad' }), {
    ok: false,
    error: 'Không tạo được tệp WAV.',
  });
  assert.equal(brokenUrl.created.length, 0);
  assert.equal(broken.exportBlobs.has('bad'), false, 'failed commit still releases the entry');

  // Missing URL.revokeObjectURL must not throw when the timer fires.
  const noRevoke = loadBlobHelpers({
    urlImpl: { createObjectURL: () => 'blob:test/no-revoke' },
    setTimeoutImpl: timers.setTimeoutImpl,
  });
  noRevoke.startExportBlob({ id: 'nr' });
  noRevoke.appendExportBlobChunk({ id: 'nr', bytes_b64: bytesToBase64(new Uint8Array([1, 2])) });
  const noRevokeResult = noRevoke.commitExportBlob({ id: 'nr' });
  assert.equal(noRevokeResult.ok, true);
  assert.doesNotThrow(() => timers.timers.at(-1).callback());
});

test('offscreen.js blob staging wiring: imports, constants, listener cases and static error copy', () => {
  const source = read('offscreen.js');
  const block = sliceBetween(
    source,
    'const exportBlobs = new Map();',
    '// MV3 offscreen documents get only',
    'offscreen blob staging helpers',
  );

  assert.match(
    source,
    /import\s*\{\s*WAV_MIME\s*,\s*base64ToBytes\s*\}\s*from\s*['"]\.\/lib\/wav\.js['"]/u,
    'offscreen.js must import WAV_MIME + base64ToBytes from lib/wav.js',
  );
  assert.match(block, /const exportBlobs = new Map\(\);/u);
  assert.match(block, /const BLOB_URL_TTL_MS = 60_000;/u);
  assert.match(block, /const BLOB_MAX_ENTRIES = 4;/u);
  assert.match(block, /new Blob\(entry\.parts, \{ type: WAV_MIME \}\)/u);
  assert.match(block, /URL\.createObjectURL\(blob\)/u);
  assert.match(block, /URL\.revokeObjectURL\?\.\(url\)/u);
  assert.match(block, /timer\?\.unref\?\.\(\);/u);
  assert.match(block, /if \(!entry\.bytes \|\| /u, 'empty buffers cannot be committed');

  // Static error copy (no interpolation, no user text).
  for (const message of [
    'Thiếu mã bộ đệm WAV.',
    'Bộ đệm WAV đã tồn tại.',
    'Quá nhiều bộ đệm WAV đang mở.',
    'Không tìm thấy bộ đệm WAV.',
    'Dữ liệu WAV không hợp lệ.',
    'Không có dữ liệu WAV để tạo tệp.',
    'Không tạo được tệp WAV.',
  ]) {
    assert.ok(block.includes(message), `offscreen blob helper must return ${JSON.stringify(message)}`);
  }
  assert.doesNotMatch(block, /\$\{/u, 'blob error messages must not interpolate any input');
  assert.doesNotMatch(block, /\bconsole\s*\./u, 'blob staging helpers must never log');

  // Listener routes the three additive EXPORT_MSG blob messages to the helpers
  // through respond(Promise.resolve(...)) so responses stay async/serialised.
  for (const [name, fn] of [
    ['BLOB_START', 'startExportBlob'],
    ['BLOB_CHUNK', 'appendExportBlobChunk'],
    ['BLOB_COMMIT', 'commitExportBlob'],
  ]) {
    assert.match(
      source,
      new RegExp(
        `case EXPORT_MSG\\.${name}:\\s*return respond\\(Promise\\.resolve\\(${fn}\\(message\\)\\)\\);`,
        'u',
      ),
      `offscreen.js listener must handle EXPORT_MSG.${name} via ${fn}(message)`,
    );
  }
  // The listener still rejects messages for other targets first.
  assert.match(
    source,
    /if \(!message \|\| message\.target !== TARGET\.OFFSCREEN\) return false;/u,
    'blob staging messages are only accepted with target offscreen',
  );
  // Offscreen must not use chrome.storage (no permission there): only runtime.
  assert.doesNotMatch(source, /chrome\.storage\s*\./u, 'offscreen.js must not call chrome.storage');
});

test('background.js WAV export internals: blob staging + download call shape, no logging, text-free logs', () => {
  const background = read('background.js');

  const exportSection = sliceBetween(
    background,
    'let exportJob = null;',
    'export async function togglePlaybackAction',
    'background WAV export section',
  );
  assert.ok(exportSection.length > 2000, 'expected the full export collector section');
  assert.doesNotMatch(
    exportSection,
    /\bconsole\s*\./u,
    'the WAV export collector must never log (privacy: text/audio)',
  );

  // Blob staging protocol + download call: blob: URL, safe filename from UTC
  // time, silent uniquify; no data: URL path remains.
  assert.match(background, /async function sendToAudioDocument\(payload\) \{/u);
  assert.match(background, /async function createWavBlobUrl\(wavBytes\) \{/u);
  assert.match(background, /const BLOB_CHUNK_BYTES = 0x180000;/u, 'chunk size must be 0x180000 (1.5 MiB)');
  assert.match(background, /type: EXPORT_MSG\.BLOB_START,/u);
  assert.match(background, /type: EXPORT_MSG\.BLOB_CHUNK,/u);
  assert.match(background, /bytes_b64: bytesToBase64\(slice\)/u);
  assert.match(background, /type: EXPORT_MSG\.BLOB_COMMIT,/u);
  assert.match(background, /return commit\.url;/u, 'createWavBlobUrl must return the committed blob: URL');
  assert.match(background, /const url = await createWavBlobUrl\(wav\);/u);
  assert.match(background, /chrome\.downloads\.download\(\s*\{/u, 'must use chrome.downloads.download');
  assert.match(background, /const filename = wavFilename\(new Date\(\)\);/u, 'filename must come from wavFilename(now)');
  assert.match(
    background,
    /chrome\.downloads\.download\(\s*\{\s*url,\s*filename,\s*saveAs:\s*false,\s*conflictAction:\s*'uniquify',?\s*\}\)/u,
    'download receives the blob URL + safe filename with saveAs:false and conflictAction:uniquify',
  );
  assert.doesNotMatch(background, /data:audio\/wav/u, 'no data:audio URL may be constructed');
  assert.doesNotMatch(background, /data:\$\{/u, 'no data: URL template may remain');
  assert.doesNotMatch(exportSection, /dataUrl/u, 'the old dataUrl variable must be gone');

  // Export frames are intercepted before relayHostFrame in onHostFrame.
  assert.match(
    background,
    /exportJob\s*&&\s*message\.request_id\s*===\s*exportJob\.requestId[\s\S]{0,200}?handleExportFrame\(message\);\s*return;/u,
    'export frames must be intercepted in onHostFrame before reaching the player',
  );

  // Every console.* line in background.js stays free of user text variables.
  const logLines = background
    .split(/\r?\n/u)
    .filter((line) => /\bconsole\s*\.\w+\s*\(/u.test(line) && !line.trimStart().startsWith('//'));
  assert.ok(logLines.length > 0, 'sanity: background.js has its known diagnostics');
  for (const line of logLines) {
    assert.doesNotMatch(
      line,
      /rawText|selectionText|limited\.text|extracted\.text|message\.text|frame\.text|\.text\b/u,
      `console line must not log user text: ${line.trim()}`,
    );
  }

  // wav.js is a pure helper: no Node imports, no DOM, no logging.
  const wav = read('lib', 'wav.js');
  assert.doesNotMatch(wav, /\bconsole\s*\./u);
  assert.doesNotMatch(wav, /\bprocess\.|\brequire\(|node:/u, 'lib/wav.js must not depend on Node APIs');
  assert.doesNotMatch(wav, /\bdocument\.|\bwindow\./u, 'lib/wav.js must not depend on the DOM');
});

test('README documents WAV export: menu, popup button, format, filename, permission, limits, errors, stop notice, privacy', () => {
  const doc = read('README.md');

  // Entry points and format.
  for (const term of [
    'Tải audio (.wav)',
    'Tải WAV trang này',
    '48 kHz',
    '16-bit',
    'mono',
    'read-aloud-YYYYMMDD-HHMMSS.wav',
    'read-aloud-',
    'MENU_IDS.EXPORT_SELECTION',
    'export-selection',
    'export-page',
    'extractMainContent(document)',
    'lib/wav.js',
  ]) {
    assert.ok(doc.includes(term), `README must document ${JSON.stringify(term)}`);
  }

  // Permission and download API.
  assert.match(doc, /`downloads`/u, 'README must document the downloads permission');
  assert.match(doc, /chrome\.downloads\.download/u, 'README must document the downloads API call');
  assert.match(doc, /url:\s*blobUrl/u, 'README must show chrome.downloads.download using the blob: URL');
  assert.match(doc, /conflictAction:'uniquify'|conflictAction:\s*'uniquify'/u);
  assert.match(doc, /menu chuột phải 5 mục/iu, 'README must say the context menu has 5 items');

  // Blob staging protocol (replaces the old data: URL path).
  for (const term of [
    'BLOB_START',
    'BLOB_CHUNK',
    'BLOB_COMMIT',
    'tts/export/blob-start',
    'tts/export/blob-chunk',
    'tts/export/blob-commit',
    'EXPORT_MSG',
    'BLOB_CHUNK_BYTES',
    '0x180000',
    '1,5 MiB',
    'Blob',
    'WAV_MIME',
    'URL.createObjectURL',
    'URL.revokeObjectURL',
    '60 s',
    'Blob URL',
  ]) {
    assert.ok(doc.includes(term), `README must document blob staging detail ${JSON.stringify(term)}`);
  }
  assert.match(doc, /Blob\(parts, \{type: WAV_MIME\}\)/u, 'README must describe building the Blob with WAV_MIME');
  assert.match(doc, /URL\.createObjectURL\(blob\)/u);
  assert.match(doc, /URL\.revokeObjectURL\(url\)/u);
  assert.match(doc, /không dùng `data:` URL/u, 'README must explain the blob URL replaces the data: URL');
  assert.match(doc, /không còn đường `data:` URL/u, 'README must state no data: URL path remains');
  assert.doesNotMatch(doc, /data:audio\/wav;base64,/u, 'the stale data: URL claim must be gone');

  // Context-menu export-selection targets the clicked frame, not a broadcast.
  assert.match(doc, /đúng frame\s+được bấm/u, 'README must say export-selection targets the clicked frame');
  assert.ok(doc.includes('info.frameId'), 'README must document info.frameId as the clicked frame');
  assert.match(doc, /frameId:\s*info\.frameId\s*\?\?\s*0/u, 'README must document the frameId default of 0');
  assert.match(doc, /không broadcast/iu, 'README must say export-selection is not broadcast to every iframe');
  const menuSection = doc.slice(doc.indexOf('Menu chuột phải 5 mục'), doc.indexOf('## Xuất audio WAV'));
  assert.ok(menuSection.length > 0, 'README must keep the context-menu section');
  assert.match(
    menuSection,
    /Tải audio \(\.wav\)[\s\S]{0,400}?info\.frameId/u,
    'the menu item description must explain the clicked-frame targeting',
  );

  // Raw cap rejects; expanded prepared text is truncated at a word boundary and exported.
  assert.match(doc, /văn bản\s+thô/u, 'README must distinguish the raw-text cap');
  assert.match(doc, /không\*\* báo `TOO_LONG` mà cắt phần/u, 'README must say expanded text is truncated, not TOO_LONG');
  assert.match(doc, /ranh giới từ \(khoảng trắng\/xuống dòng\)/u, 'README must describe the truncation boundary');
  assert.match(doc, /3 000 ký tự đầu/u, 'README must say only the first 3000 chars are sent');
  assert.match(doc, /rồi mới gửi\s+host \(`speak`\)/u, 'README must say the truncated text is what is sent to the host');

  // Native host only: OS voice and host-unavailable errors.
  assert.match(doc, /giọng hệ điều hành không xuất được tệp/iu, 'README must explain the OS voice cannot export');
  assert.match(doc, /Chưa kết nối được bộ đọc\s+VieNeu/u, 'README must document the host-unavailable error');
  assert.match(doc, /native host/iu);

  // Limits and error codes.
  assert.match(doc, /EXPORT_LIMITS/u);
  assert.match(doc, /3 000 ký tự/u, 'README must document the 3000-char cap');
  assert.match(doc, /24 MB/u, 'README must document the 24 MB cap');
  assert.match(doc, /10 phút/u, 'README must document the timeout');
  for (const code of [
    'EXPORT_BUSY',
    'EMPTY_TEXT',
    'TOO_LONG',
    'TOO_LARGE',
    'BAD_FRAME',
    'NO_AUDIO',
    'DOWNLOAD_FAILED',
    'NATIVE_UNAVAILABLE',
    'HOST_CRASHED',
    'HOST_STOPPED',
    'SUPERSEDED',
    'CANCELLED',
  ]) {
    assert.ok(doc.includes(code), `README must document export error code ${code}`);
  }

  // Playback stop notice + skipNativeStop handshake.
  assert.ok(doc.includes('Đã dừng đọc để xuất tệp WAV.'), 'README must document the stop-for-export toast');
  assert.ok(doc.includes('skipNativeStop'), 'README must document skipNativeStop');
  assert.match(doc, /Đã tải tệp WAV/u, 'README must document the done toast prefix');

  // Privacy: text is never logged, never in the filename.
  assert.match(doc, /không chứa văn bản người dùng/iu, 'README must say the filename never contains user text');
  assert.match(doc, /không ghi nội dung văn bản/iu, 'README must say text is not logged');
});
