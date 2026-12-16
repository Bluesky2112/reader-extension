// Integration test for the REAL native host (host/host.py) with no mocks and no
// model stubs. The interpreter/model/voices come from the launcher that
// host/install.ps1 generated for THIS machine (that is what Chrome spawns),
// falling back to the documented environment overrides and then a bare python
// on PATH. Nothing machine-specific is hardcoded here, and the repo's host.py
// (the working tree) is always the code under test - the installed launcher
// only contributes the resolved paths.
//
// What this pins that unit tests cannot:
//   * the stdio framing works on a real Windows pipe (binary mode, UTF-8);
//   * `list_voices` really returns the 25 voices of the user's install;
//   * `warm` acknowledges immediately and `status` reports model_loaded;
//   * `speak` streams >= 2 WAV frames, `final` only on the last, then `done`,
//     every frame under the 800 000-char base64 cap, 48 kHz mono PCM16;
//   * the injected punctuation silence is really in the samples (comma 150 ms,
//     full stop 420 ms, newline 600 ms - measured at exact digital zero);
//   * `stop` acknowledges in < 300 ms and the in-flight request ends CANCELLED;
//   * stdin EOF exits 0 immediately;
//   * the log records `prewarm imports ok` and never the spoken text.
//
// It skips cleanly (and only) when the host is not installed and no
// interpreter, model or voices are reachable, so the repo stays runnable on a
// machine without the model.
// Budget on this machine: ~2 s model load (OS cache warm) + ~2 s of audio per
// scenario, i.e. well under 120 s.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const HOST_DIR = path.join(ROOT, 'host');
const HOST_PY = path.join(HOST_DIR, 'host.py');

/** Launcher written by host/install.ps1 (the repo itself ships none). */
const LAUNCHER = path.join(process.env.LOCALAPPDATA || '', 'ReadAloudLite', 'host', 'launcher.cmd');

/** `set "NAME=VALUE"` pairs from launcher.cmd (the installer's source of truth). */
function launcherValues() {
  const values = {};
  if (!existsSync(LAUNCHER)) return values;
  for (const line of readFileSync(LAUNCHER, 'utf8').split(/\r?\n/u)) {
    const text = line.trim();
    if (!text.toLowerCase().startsWith('set ')) continue;
    const body = text.slice(4).trim().replace(/^"/u, '').replace(/"$/u, '');
    const eq = body.indexOf('=');
    if (eq < 0) continue;
    const name = body.slice(0, eq).trim().toUpperCase();
    if (!name.startsWith('READALOUD_')) continue;
    values[name] = body.slice(eq + 1).trim().replace(/%APPDATA%/giu, process.env.APPDATA || '');
  }
  return values;
}

/**
 * First real python.exe on PATH. The Microsoft Store "app execution alias" is a
 * 0-byte stub that opens the Store, so a non-empty file is required.
 */
function findPythonOnPath() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of ['python.exe', 'python3.exe']) {
      const candidate = path.join(dir, name);
      try {
        if (statSync(candidate).isFile() && statSync(candidate).size > 0) return candidate;
      } catch {
        // not in this directory: keep looking
      }
    }
  }
  return null;
}

const launcher = launcherValues();
// Same order as host/install.ps1: installed launcher -> documented env override
// -> PATH. No per-machine default is baked into this file.
const PYTHON = process.env.READALOUD_PY || launcher.READALOUD_PY || findPythonOnPath();
const MODEL = process.env.READALOUD_MODEL || launcher.READALOUD_MODEL || '';
const VOICES =
  process.env.READALOUD_VOICES ||
  launcher.READALOUD_VOICES ||
  (process.env.APPDATA ? path.join(process.env.APPDATA, 'CVSS', 'voices', 'voices.json') : '');
const LOG_PATH = path.join(process.env.LOCALAPPDATA || '', 'ReadAloudLite', 'host.log');

const missing = [];
if (process.platform !== 'win32') missing.push('the host is Windows-only (msvcrt binary stdio)');
if (!existsSync(HOST_PY)) missing.push(`missing ${path.relative(ROOT, HOST_PY)}`);
if (!PYTHON) {
  missing.push(`no interpreter: install the host (${LAUNCHER}) or set READALOUD_PY / put python on PATH`);
} else if (!existsSync(PYTHON)) {
  missing.push(`interpreter not found: ${PYTHON}`);
}
if (!MODEL) missing.push('no model dir: run host/install.ps1 or set READALOUD_MODEL');
else if (!existsSync(MODEL)) missing.push(`model dir not found: ${MODEL}`);
else if (!existsSync(path.join(MODEL, 'hub'))) missing.push(`model snapshots not found: ${path.join(MODEL, 'hub')}`);
if (!VOICES) missing.push('no voices.json: run host/install.ps1 or set READALOUD_VOICES');
else if (!existsSync(VOICES)) missing.push(`voices.json not found: ${VOICES}`);
const SKIP = missing.length > 0 ? `native host runtime absent: ${missing.join('; ')}` : false;

const logSize = () => {
  try {
    return statSync(LOG_PATH).size;
  } catch {
    return 0;
  }
};

/** Bytes appended to host.log since `offset` (empty string when nothing new). */
function logSince(offset) {
  try {
    const buffer = readFileSync(LOG_PATH);
    return buffer.subarray(Math.min(offset, buffer.length)).toString('utf8');
  } catch {
    return '';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// host process client: 4-byte LE length + UTF-8 JSON, both directions
// ---------------------------------------------------------------------------

function startHost(options = {}) {
  const model = options.model ?? MODEL;
  // Always spawn the repo's host.py through the resolved interpreter: the
  // installed launcher only supplies paths (its %~dp0 would run the last
  // installed copy, not the working tree under test). The launcher's `set`
  // variables are mirrored into the environment instead, so an env override
  // stays authoritative.
  const env = {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONNOUSERSITE: '1',
    READALOUD_MODEL: model,
    READALOUD_VOICES: VOICES,
  };
  const child = spawn(PYTHON, ['-u', HOST_PY], {
    cwd: HOST_DIR,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const queue = [];
  const waiters = [];
  let stdout = Buffer.alloc(0);
  let stderr = '';
  let exited = null;

  child.stdout.on('data', (chunk) => {
    stdout = Buffer.concat([stdout, chunk]);
    while (stdout.length >= 4) {
      const length = stdout.readUInt32LE(0);
      if (stdout.length < 4 + length) break;
      const payload = stdout.subarray(4, 4 + length).toString('utf8');
      stdout = stdout.subarray(4 + length);
      const frame = JSON.parse(payload);
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(frame);
      else queue.push(frame);
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-8_000);
  });
  child.on('exit', (code, signal) => {
    exited = { code, signal };
    while (waiters.length) waiters.shift().reject(new Error(`host exited (code=${code}) before replying`));
  });

  const client = {
    child,
    get stderr() {
      return stderr;
    },
    get exited() {
      return exited;
    },
    send(payload) {
      const data = Buffer.from(JSON.stringify(payload), 'utf8');
      const head = Buffer.alloc(4);
      head.writeUInt32LE(data.length, 0);
      child.stdin.write(Buffer.concat([head, data]));
    },
    nextFrame(timeoutMs = 30_000) {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const waiter = {
          resolve: (frame) => {
            clearTimeout(timer);
            resolve(frame);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        };
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error(`timeout after ${timeoutMs} ms waiting for a host frame; stderr tail: ${stderr.slice(-500)}`));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    /** Send a request and wait for the frame carrying its request_id. */
    async request(payload, timeoutMs = 30_000) {
      client.send(payload);
      for (;;) {
        const frame = await client.nextFrame(timeoutMs);
        if (frame.request_id === payload.request_id) return frame;
      }
    },
    async close(timeoutMs = 5_000) {
      if (exited) return exited;
      child.stdin.end();
      const started = Date.now();
      while (!exited && Date.now() - started < timeoutMs) await sleep(20);
      if (!exited) child.kill();
      return exited || { code: null, signal: 'killed' };
    },
  };

  return client;
}

// ---------------------------------------------------------------------------
// WAV (PCM16 mono) parsing - no dependency, no python
// ---------------------------------------------------------------------------

function parseWav(b64) {
  const bytes = Buffer.from(b64, 'base64');
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF', 'audio_b64 must be a RIFF file');
  assert.equal(bytes.toString('ascii', 8, 12), 'WAVE', 'audio_b64 must be a WAVE file');
  let fmt = null;
  let data = null;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const body = bytes.subarray(offset + 8, offset + 8 + size);
    if (id === 'fmt ') {
      fmt = {
        format: body.readUInt16LE(0),
        channels: body.readUInt16LE(2),
        sampleRate: body.readUInt32LE(4),
        bitsPerSample: body.readUInt16LE(14),
      };
    } else if (id === 'data') {
      data = body;
    }
    offset += 8 + size + (size % 2); // chunks are word-aligned
  }
  assert.ok(fmt, 'WAV must contain a fmt chunk');
  assert.ok(data, 'WAV must contain a data chunk');
  assert.equal(fmt.format, 1, 'host audio must be uncompressed PCM');
  assert.equal(fmt.channels, 1, 'host audio must be mono');
  assert.equal(fmt.bitsPerSample, 16, 'host audio must be PCM16');
  assert.equal(fmt.sampleRate, 48_000, 'VieNeu v3 Turbo renders at 48 kHz');

  const samples = Math.floor(data.length / 2);
  const pcm = new Float32Array(samples);
  for (let i = 0; i < samples; i += 1) pcm[i] = data.readInt16LE(i * 2) / 32768;
  return { format: fmt, pcm };
}

/** Trailing run of exact digital silence (the pause the host appends), in ms. */
function trailingSilenceMs(pcm, sampleRate) {
  let index = pcm.length - 1;
  while (index >= 0 && pcm[index] === 0) index -= 1;
  return ((pcm.length - 1 - index) / sampleRate) * 1000;
}

const near = (actual, expected, tolerance, label) =>
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected}±${tolerance} ms, got ${actual.toFixed(1)} ms`,
  );

// ---------------------------------------------------------------------------
// host.py source inspection: the load guard's scope
// ---------------------------------------------------------------------------

/** Source of `    def <name>(...)` in a class body, up to the next def/class line. */
function pythonMethod(source, name) {
  const lines = source.split(/\r?\n/u);
  const start = lines.findIndex((line) => new RegExp(`^ {4}def ${name}\\(`, 'u').test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^ {0,4}(def |class |\S)/u.test(lines[end])) end += 1;
  return lines.slice(start, end).join('\n');
}

// ---------------------------------------------------------------------------
// protocol: ping, list_voices, log
// ---------------------------------------------------------------------------

test('real host: ping speaks protocol 1 and list_voices returns the 25 installed voices', { skip: SKIP }, async () => {
  const before = logSize();
  const host = startHost();
  try {
    const started = Date.now();
    const pong = await host.request({ type: 'ping', request_id: 'ping-1' });
    const pingMs = Date.now() - started;
    assert.equal(pong.ok, true);
    assert.equal(pong.type, 'pong');
    assert.equal(pong.protocol, 1, 'extension refuses any protocol but 1');
    assert.equal(pong.model, 'vieneu-v3-turbo');
    assert.equal(pong.host_version, '1.1.0', 'ping must report the host version for the handshake');
    assert.equal(pong.host_build, '2026-12-16', 'ping must report the host build');

    const listing = await host.request({ type: 'list_voices', request_id: 'voices-1' });
    assert.equal(listing.ok, true, JSON.stringify(listing));
    assert.equal(listing.voices.length, 25, `expected 25 voices, got ${listing.voices.length}`);
    assert.equal(listing.default_voice, 'Adam bựa');
    const ids = listing.voices.map((voice) => voice.id);
    assert.ok(ids.includes('Adam bựa'), 'the default voice must be in the catalogue');
    assert.ok(ids.includes('Hải Đăng'), 'the user-reported voice must be in the catalogue');
    for (const voice of listing.voices) {
      assert.equal(voice.offline, true, `${voice.id}: every installed voice is offline`);
      assert.equal(typeof voice.label, 'string');
    }
    assert.equal(listing.voices.filter((voice) => voice.default).length, 1, 'exactly one default voice');

    const exit = await host.close();
    assert.equal(exit.code, 0, 'EOF on stdin must exit 0');
    assert.ok(pingMs < 5_000, `ping took ${pingMs} ms; it must not wait for the model`);

    const appended = logSince(before);
    assert.match(appended, /prewarm imports ok/u, 'the host must prewarm numpy/soundfile on the main thread');
    assert.match(appended, /host start/u);
    assert.match(appended, /stdin EOF -> exit/u, 'EOF must be logged as the exit reason');
  } finally {
    if (!host.exited) host.child.kill();
  }
});

// ---------------------------------------------------------------------------
// warm -> status -> speak: frames, final flag, size cap, punctuation silence
// ---------------------------------------------------------------------------

test('real host: warm/status/speak stream sentence frames with audible punctuation pauses', { skip: SKIP }, async () => {
  const before = logSize();
  const host = startHost();
  const text = 'Xin chào, đây là bài kiểm tra. Bạn có nghe rõ không?';
  try {
    const warmSent = Date.now();
    const warm = await host.request({ type: 'warm', request_id: 'warm-1' }, 15_000);
    const warmMs = Date.now() - warmSent;
    assert.equal(warm.ok, true);
    assert.ok(warmMs < 1_000, `warm must acknowledge without loading (took ${warmMs} ms)`);

    let status = null;
    const loading = Date.now();
    while (Date.now() - loading < 90_000) {
      await sleep(200);
      status = await host.request({ type: 'status', request_id: `status-${Date.now()}` }, 10_000);
      if (status.model_loaded) break;
    }
    const loadMs = Date.now() - loading;
    assert.equal(status?.model_loaded, true, `model did not load within 90 s: ${JSON.stringify(status)}`);
    assert.equal(status.sample_rate, 48_000);
    assert.equal(status.host_version, '1.1.0', 'status must report the host version for the handshake');
    assert.equal(status.host_build, '2026-12-16', 'status must report the host build');

    const speakSent = Date.now();
    host.send({ type: 'speak', request_id: 'speak-1', text, voice_id: 'Adam bựa', speed: 1.0 });

    const frames = [];
    let done = null;
    let firstFrameMs = null;
    for (;;) {
      const frame = await host.nextFrame(90_000);
      if (frame.request_id !== 'speak-1') continue;
      if (frame.audio_b64) {
        if (firstFrameMs == null) firstFrameMs = Date.now() - speakSent;
        frames.push(frame);
        continue;
      }
      if (frame.done === true) {
        done = frame;
        break;
      }
      if (frame.ok === false) assert.fail(`speak failed: ${JSON.stringify(frame)}`);
    }
    const totalMs = Date.now() - speakSent;

    // >= 2 frames, `final` on the last frame only.
    assert.ok(frames.length >= 2, `expected >= 2 audio frames, got ${frames.length}`);
    frames.forEach((frame, index) => {
      assert.equal(frame.sample_rate, 48_000);
      assert.ok(frame.audio_b64.length < 800_000, `frame ${index}: ${frame.audio_b64.length} base64 chars exceeds the safe cap`);
      assert.equal(frame.seq, index, 'seq must be 0..n without gaps');
      assert.equal(typeof frame.duration_ms, 'number');
      assert.equal(Boolean(frame.final), index === frames.length - 1, `frame ${index}: final must be true only on the last frame`);
    });
    assert.equal(done.ok, true);
    assert.equal(done.done, true);

    // The four-sentence-marker passage splits at the comma, the full stop and at
    // the end: frame 0 carries the comma pause, frame 1 the full-stop pause.
    const decoded = frames.map((frame) => parseWav(frame.audio_b64));
    for (const { format } of decoded) {
      assert.equal(format.sampleRate, 48_000);
      assert.equal(format.bitsPerSample, 16);
      assert.equal(format.channels, 1);
    }

    const commaPause = trailingSilenceMs(decoded[0].pcm, 48_000);
    const stopPause = trailingSilenceMs(decoded[1].pcm, 48_000);
    near(commaPause, 150, 6, 'comma pause (spec: 120-180 ms)');
    near(stopPause, 420, 6, 'full-stop pause (spec: 350-500 ms)');
    assert.ok(
      commaPause < stopPause,
      `a full stop must pause longer than a comma (comma ${commaPause} ms >= stop ${stopPause} ms)`,
    );

    // A newline boundary is the longest pause (600 ms).
    host.send({ type: 'speak', request_id: 'speak-newline', text: 'Câu một.\nCâu hai.', voice_id: 'Adam bựa', speed: 1.0 });
    const newlineFrames = [];
    for (;;) {
      const frame = await host.nextFrame(90_000);
      if (frame.request_id !== 'speak-newline') continue;
      if (frame.audio_b64) newlineFrames.push(frame);
      if (frame.done === true) break;
      if (frame.ok === false) assert.fail(`newline speak failed: ${JSON.stringify(frame)}`);
    }
    assert.ok(newlineFrames.length >= 2, 'a newline must split the passage into at least two frames');
    const newlinePause = trailingSilenceMs(parseWav(newlineFrames[0].audio_b64).pcm, 48_000);
    near(newlinePause, 600, 6, 'newline pause (spec: 600 ms)');

    assert.equal((await host.close()).code, 0);

    const appended = logSince(before);
    assert.match(appended, /speak done request_id=speak-1/u, 'the host log must record a completed speak');
    assert.doesNotMatch(
      appended,
      /Xin chào|bài kiểm tra|nghe rõ|speak failed|SYNTH_FAILED|job crashed|model load failed/u,
      'the log must never contain the spoken text and must not report a failure',
    );
    assert.ok(firstFrameMs < 60_000, `first frame took ${firstFrameMs} ms (host guard is 60 s)`);
    assert.ok(totalMs < 90_000, `passage took ${totalMs} ms`);
    assert.ok(loadMs < 90_000, `model load took ${loadMs} ms`);
  } finally {
    if (!host.exited) host.child.kill();
  }
});

// ---------------------------------------------------------------------------
// stop: fast ack, in-flight CANCELLED, EOF exit
// ---------------------------------------------------------------------------

test('real host: stop acknowledges in < 300 ms and cancels the in-flight speak', { skip: SKIP }, async () => {
  const host = startHost();
  try {
    const warm = await host.request({ type: 'warm', request_id: 'warm-stop' }, 15_000);
    assert.equal(warm.ok, true);
    let status = null;
    const started = Date.now();
    while (!status?.model_loaded && Date.now() - started < 90_000) {
      await sleep(200);
      status = await host.request({ type: 'status', request_id: `status-stop-${Date.now()}` }, 10_000);
    }
    assert.equal(status?.model_loaded, true, 'model must load before the stop scenario');

    // Long enough that synthesis is still in flight when we stop it.
    const longText = Array.from({ length: 12 }, (_, i) => `Đây là câu số ${i + 1} của bài kiểm tra dừng.`).join(' ');
    host.send({ type: 'speak', request_id: 'speak-stop', text: longText, voice_id: 'Hải Đăng', speed: 1.0 });

    // Wait for the first audio frame: the job is definitely in flight now.
    for (;;) {
      const frame = await host.nextFrame(90_000);
      if (frame.request_id !== 'speak-stop') continue;
      if (frame.audio_b64 || frame.ok === false) break;
    }

    const stopSent = Date.now();
    host.send({ type: 'stop', request_id: 'stop-1' });

    let ack = null;
    let cancelled = null;
    const deadline = Date.now() + 5_000;
    while ((!ack || !cancelled) && Date.now() < deadline) {
      const frame = await host.nextFrame(5_000);
      if (frame.request_id === 'stop-1') ack = { frame, at: Date.now() };
      if (frame.request_id === 'speak-stop' && frame.ok === false) cancelled = frame;
    }
    const ackMs = ack ? ack.at - stopSent : Infinity;

    assert.ok(ack, 'stop must be acknowledged');
    assert.equal(ack.frame.ok, true);
    assert.ok(ackMs < 300, `stop ack took ${ackMs} ms; the reader thread must not wait for synthesis`);
    assert.ok(cancelled, 'the in-flight speak must end with a CANCELLED frame');
    assert.equal(cancelled.error?.code, 'CANCELLED');
    assert.equal(cancelled.request_id, 'speak-stop');

    const eofSent = Date.now();
    const exit = await host.close();
    const exitMs = Date.now() - eofSent;
    assert.equal(exit.code, 0, 'EOF must exit 0');
    assert.ok(exitMs < 2_000, `EOF exit took ${exitMs} ms`);
  } finally {
    if (!host.exited) host.child.kill();
  }
});

// ---------------------------------------------------------------------------
// load guard: a failed load must leave a live, model-less host (no 120 s wait)
// ---------------------------------------------------------------------------

test('real host: a missing model answers MODEL_MISSING and the host stays alive', { skip: SKIP }, async () => {
  const before = logSize();
  // A path that cannot exist: the engine fails its isdir check immediately, so
  // the guarded load returns in milliseconds - no 120 s wait, no false timer.
  const absentModel = path.join(HOST_DIR, 'no-such-model-dir-for-tests');
  const host = startHost({ model: absentModel });
  try {
    const warmSent = Date.now();
    const warm = await host.request({ type: 'warm', request_id: 'warm-bad-model' }, 15_000);
    const warmMs = Date.now() - warmSent;
    assert.equal(warm.ok, true, 'warm must still acknowledge immediately');
    assert.notEqual(warm.model_loaded, true, 'warm must not claim a model it cannot load');
    assert.equal(warm.model_loading, true);
    assert.ok(warmMs < 5_000, `warm ack took ${warmMs} ms; the load must not block the reply`);

    // The worker's guarded load fails; the request must hear MODEL_MISSING
    // instead of a SYNTH_FAILED crash or a silent hang.
    const failed = await host.request(
      { type: 'speak', request_id: 'speak-bad-model', text: 'Xin chào, đây là câu thử.', voice_id: 'Adam bựa', speed: 1.0 },
      30_000,
    );
    assert.equal(failed.ok, false, `speak must fail loudly: ${JSON.stringify(failed)}`);
    assert.equal(failed.request_id, 'speak-bad-model');
    assert.equal(failed.error?.code, 'MODEL_MISSING', `expected MODEL_MISSING, got ${JSON.stringify(failed.error)}`);

    // B1 behaviour: a failed load disarms the guard - the host must survive
    // well past the moment a stale timer would matter and keep answering.
    await sleep(2_100);
    assert.equal(host.exited, null, `host exited after a failed load: ${JSON.stringify(host.exited)}; stderr: ${host.stderr.slice(-500)}`);

    const status = await host.request({ type: 'status', request_id: 'status-bad-model' }, 10_000);
    assert.equal(status.ok, true);
    assert.equal(status.model_loaded, false, 'a failed load leaves model_loaded false');
    assert.equal(status.model_loading, false, 'a failed load must clear the loading flag');

    const pong = await host.request({ type: 'ping', request_id: 'ping-bad-model' }, 5_000);
    assert.equal(pong.ok, true);
    assert.equal(pong.type, 'pong');

    const exit = await host.close();
    assert.equal(exit.code, 0, 'EOF after a failed load must still exit 0');

    const appended = logSince(before);
    assert.match(appended, /model load failed code=MODEL_MISSING/u, 'the failed load must be logged with its code');
    assert.doesNotMatch(appended, /model load exceeded/u, 'a load that failed early must never trip the 120 s guard');
  } finally {
    if (!host.exited) host.child.kill();
  }
});

// ---------------------------------------------------------------------------
// load guard scope: static proof that the timer covers the load, not the job
// ---------------------------------------------------------------------------

test('host.py: the load guard wraps engine.load() only, never _run(job)', () => {
  const source = readFileSync(HOST_PY, 'utf8');
  const loadGuarded = pythonMethod(source, '_load_model_guarded');
  const worker = pythonMethod(source, '_worker');
  const run = pythonMethod(source, '_run');

  assert.ok(loadGuarded, 'host.py must define Host._load_model_guarded');
  assert.ok(worker, 'host.py must define Host._worker');
  assert.ok(run, 'host.py must define Host._run');

  // The guard is armed inside the load helper, before the blocking load call,
  // and disarmed in a finally after it.
  const armAt = loadGuarded.indexOf('self._arm_load_guard()');
  const loadAt = loadGuarded.indexOf('self.engine.load()');
  const disarmAt = loadGuarded.lastIndexOf('self._disarm_load_guard()');
  assert.ok(armAt >= 0, '_load_model_guarded must arm the load guard');
  assert.ok(loadAt > armAt, '_load_model_guarded must arm the guard before engine.load()');
  assert.ok(disarmAt > loadAt, '_load_model_guarded must disarm the guard after engine.load()');
  assert.match(
    loadGuarded,
    /finally:\s*\n\s*self\._disarm_load_guard\(\)/u,
    'the load guard must be disarmed in a finally so a failed load cannot leave a stale killer',
  );

  // Exactly one call site: the load path. If a second one ever wraps the job,
  // the 120 s deadline silently covers synthesis again (the regression this
  // test exists for).
  const callSites = source.match(/self\._arm_load_guard\(\)/gu) || [];
  assert.equal(callSites.length, 1, `expected exactly one _arm_load_guard() call, found ${callSites.length}`);
  assert.ok(loadGuarded.includes('self._arm_load_guard()'), 'the only _arm_load_guard() call must live in _load_model_guarded');

  // The worker loads first, then runs the job - and never arms the load guard
  // around the job itself.
  const guardedLoadAt = worker.indexOf('self._load_model_guarded(');
  const runAt = worker.indexOf('self._run(job)');
  assert.ok(guardedLoadAt >= 0, '_worker must perform the load through _load_model_guarded()');
  assert.ok(runAt > guardedLoadAt, '_worker must load before it runs the job');
  assert.ok(!worker.includes('_arm_load_guard('), '_worker must not arm the load guard around the job');
  assert.ok(!run.includes('_arm_load_guard('), '_run(job) must not be wrapped by the load guard');
  assert.ok(!run.includes('_on_load_timeout'), '_run(job) must not be able to trip the load guard');

  // The two budgets stay distinct: load guard vs per-sentence deadline.
  assert.match(source, /^LOAD_GUARD_S = 120\.0$/mu);
  assert.match(source, /^SENTENCE_TIMEOUT_S = 120\.0$/mu);
});
