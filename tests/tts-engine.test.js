// Regression tests for host/tts_engine.py's chunk budget and sentence
// boundaries (TEXT2SPEAK-10).
//
// Two layers:
//   * Static pins on the Python source: infer_max_chars constants and wiring,
//     the old tight 4x+64 budget removed, no soft sentence split.
//   * Runtime checks through the real interpreter found the same way the host
//     is installed (launcher -> READALOUD_PY -> PATH): split_sentences pause
//     mapping and VieNeu's normalize_to_chunks_v3_with_gaps on the host's own
//     segments. Runtime tests skip cleanly when Python/vieneu_utils is absent.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const HOST_DIR = path.join(ROOT, 'host');
const ENGINE_PATH = path.join(HOST_DIR, 'tts_engine.py');
const ENGINE = readFileSync(ENGINE_PATH, 'utf8');

// ---------------------------------------------------------------------------
// interpreter lookup (same order as tests/host-protocol.test.js)
// ---------------------------------------------------------------------------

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
// Installed launcher -> documented env override -> PATH.
const PYTHON = process.env.READALOUD_PY || launcher.READALOUD_PY || findPythonOnPath();
const PYTHON_ENV = {
  ...process.env,
  PYTHONUTF8: '1',
  PYTHONIOENCODING: 'utf-8',
  PYTHONNOUSERSITE: '1',
};

function probePython(source) {
  if (!PYTHON || !existsSync(PYTHON)) return false;
  const result = spawnSync(PYTHON, ['-c', source], {
    env: PYTHON_ENV,
    timeout: 30_000,
    windowsHide: true,
  });
  return !result.error && result.status === 0;
}

const PYTHON_OK = probePython('import sys; sys.stdout.write("ok")');
const SKIP_PYTHON = PYTHON_OK
  ? false
  : `python unavailable: ${PYTHON || `none (checked ${LAUNCHER} and PATH)`}`;
const VIENEU_OK =
  PYTHON_OK && probePython('from vieneu_utils.phonemize_text import normalize_to_chunks_v3_with_gaps');
const SKIP_VIENEU = !PYTHON_OK
  ? SKIP_PYTHON
  : VIENEU_OK
    ? false
    : `vieneu_utils.phonemize_text could not be imported by ${PYTHON}`;

/** Run a Python snippet that reads a JSON payload on stdin and prints JSON. */
function runPythonJson(source, payload) {
  const result = spawnSync(PYTHON, ['-u', '-c', source], {
    cwd: HOST_DIR,
    env: PYTHON_ENV,
    input: Buffer.from(JSON.stringify(payload), 'utf8'),
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) {
    assert.fail(`spawning ${PYTHON} failed: ${result.error.message}`);
  }
  assert.equal(
    result.status,
    0,
    `python exited ${result.status}; stderr: ${(result.stderr || '').slice(-2_000)}`,
  );
  return JSON.parse(result.stdout);
}

// ---------------------------------------------------------------------------
// Python source helpers (source is treated as Read-only data)
// ---------------------------------------------------------------------------

/** Source of a top-level `def <name>(...)`, up to the next column-0 line. */
function pythonTopLevelDef(source, name) {
  const lines = source.split(/\r?\n/u);
  const start = lines.findIndex((line) => new RegExp(`^def ${name}\\(`, 'u').test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && (lines[end].trim() === '' || /^[ \t]/u.test(lines[end]))) end += 1;
  return lines.slice(start, end).join('\n');
}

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
// static source pins
// ---------------------------------------------------------------------------

test('tts_engine.py: infer_max_chars widens the budget and _pcm uses it', () => {
  assert.match(ENGINE, /^INFER_MIN_MAX_CHARS\s*=\s*2048\b/mu, 'minimum max_chars must be 2048');
  assert.match(ENGINE, /^INFER_MAX_CHARS_MULTIPLIER\s*=\s*20\b/mu, 'per-char multiplier must be 20');
  assert.match(ENGINE, /^INFER_MAX_CHARS_SLACK\s*=\s*512\b/mu, 'slack must be 512');

  const infer = pythonTopLevelDef(ENGINE, 'infer_max_chars');
  assert.ok(infer, 'host/tts_engine.py must define infer_max_chars(text)');
  assert.match(
    infer,
    /return\s+max\(\s*INFER_MIN_MAX_CHARS\s*,\s*len\(\s*text\s*\)\s*\*\s*INFER_MAX_CHARS_MULTIPLIER\s*\+\s*INFER_MAX_CHARS_SLACK\s*,?\s*\)/u,
    'infer_max_chars must return max(2048, len(text) * 20 + 512) via its constants',
  );

  const pcm = pythonMethod(ENGINE, '_pcm');
  assert.ok(pcm, 'TtsEngine._pcm must exist');
  assert.match(
    pcm,
    /max_chars\s*=\s*infer_max_chars\(\s*text\s*\)/u,
    'TtsEngine._pcm must derive max_chars from infer_max_chars(text)',
  );
  assert.match(
    pcm,
    /tts\.infer\([\s\S]*max_chars\s*=\s*max_chars/u,
    'TtsEngine._pcm must pass max_chars to tts.infer()',
  );

  // The old tight budget is what made VieNeu re-chunk normalised text and
  // insert "." + silence where the host saw no punctuation.
  assert.doesNotMatch(ENGINE, /len\(\s*text\s*\)\s*\*\s*4\s*\+\s*64/u, 'old len(text) * 4 + 64 budget must be gone');
  assert.doesNotMatch(ENGINE, /4\s*\*\s*len\(\s*text\s*\)\s*\+\s*64/u, 'old 4 * len(text) + 64 budget must be gone');
  assert.doesNotMatch(ENGINE, /\b_soft_split\b/u, 'soft sentence split must be gone');
  assert.doesNotMatch(ENGINE, /\bMAX_SENTENCE\b/u, 'MAX_SENTENCE soft-split constant must be gone');
});

// ---------------------------------------------------------------------------
// runtime: split_sentences pause mapping
// ---------------------------------------------------------------------------

const SPLIT_SCRIPT = `
import json, sys
payload = json.loads(sys.stdin.buffer.read().decode('utf-8'))
sys.path.insert(0, payload['host_dir'])
import tts_engine
out = []
for text in payload['texts']:
    out.append({
        'text': text,
        'segments': [[segment, pause] for segment, pause in tts_engine.split_sentences(text)],
    })
sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode('utf-8'))
`;

// [input, expected [(segment, tail_pause_ms), ...]]
const SPLIT_CASES = [
  // , ; : — – -> 150 ms; . ! ? … -> 420 ms; newline -> 600 ms
  ['một, hai', [['một,', 150], ['hai', 0]]],
  ['một; hai', [['một;', 150], ['hai', 0]]],
  ['một: hai', [['một:', 150], ['hai', 0]]],
  ['một\u2014 hai', [['một\u2014', 150], ['hai', 0]]],
  ['một\u2013 hai', [['một\u2013', 150], ['hai', 0]]],
  ['một. hai', [['một.', 420], ['hai', 0]]],
  ['một! hai', [['một!', 420], ['hai', 0]]],
  ['một? hai', [['một?', 420], ['hai', 0]]],
  ['một\u2026 hai', [['một\u2026', 420], ['hai', 0]]],
  ['một\nhai', [['một', 600], ['hai', 0]]],

  // No punctuation -> one whole segment; decimal comma never splits.
  ['một hai ba', [['một hai ba', 0]]],
  ['2023 ổng nghỉ.', [['2023 ổng nghỉ.', 0]]],
  ['Huy động được 6,5 triệu đô.', [['Huy động được 6,5 triệu đô.', 0]]],

  // Only the real comma followed by text is a boundary.
  [
    'Tháng 10/2025 OpenAI mua luôn công ty, cả đội qua OpenAI.',
    [['Tháng 10/2025 OpenAI mua luôn công ty,', 150], ['cả đội qua OpenAI.', 0]],
  ],

  // Trailing punctuation without following text: single segment, pause 0.
  ['một,', [['một,', 0]]],
  ['một.', [['một.', 0]]],
  ['một;', [['một;', 0]]],
];

test('split_sentences: real punctuation only, pauses map to 150/420/600 ms', { skip: SKIP_PYTHON }, () => {
  const results = runPythonJson(SPLIT_SCRIPT, {
    host_dir: HOST_DIR,
    texts: SPLIT_CASES.map(([text]) => text),
  });
  assert.equal(results.length, SPLIT_CASES.length, 'python must return one result per case');
  SPLIT_CASES.forEach(([text, expected], index) => {
    assert.equal(results[index].text, text);
    assert.deepEqual(
      results[index].segments,
      expected,
      `split_sentences(${JSON.stringify(text)})`,
    );
  });
});

// ---------------------------------------------------------------------------
// runtime: VieNeu normalize_to_chunks_v3_with_gaps keeps host segments whole
// ---------------------------------------------------------------------------

const CHUNK_SCRIPT = `
import json, sys
payload = json.loads(sys.stdin.buffer.read().decode('utf-8'))
sys.path.insert(0, payload['host_dir'])
import tts_engine
from vieneu_utils.phonemize_text import normalize_to_chunks_v3_with_gaps
out = []
for segment in payload['segments']:
    max_chars = tts_engine.infer_max_chars(segment)
    chunks, gaps = normalize_to_chunks_v3_with_gaps(segment, max_chars=max_chars)
    out.append({
        'segment': segment,
        'max_chars': max_chars,
        'host_segments': [[text, pause] for text, pause in tts_engine.split_sentences(segment)],
        'chunks': chunks,
        'gaps': gaps,
    })
sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode('utf-8'))
`;

const CHUNK_SEGMENTS = [
  '2023 ổng nghỉ.',
  'AI nổi trên màn hình Mac,',
  'Huy động được 6,5 triệu đô.',
  'Tháng 10/2025 OpenAI mua luôn công ty,',
  'cả đội qua OpenAI.',
  '2023 2024 2025 2026',
  'Tháng 10/2025 11/2026 12/2027 01/2028 02/2029 03/2030',
];

test(
  'infer_max_chars: VieNeu emits one chunk with no inserted "." or gaps for every host segment',
  { skip: SKIP_VIENEU },
  () => {
    const results = runPythonJson(CHUNK_SCRIPT, {
      host_dir: HOST_DIR,
      segments: CHUNK_SEGMENTS,
    });
    assert.equal(results.length, CHUNK_SEGMENTS.length, 'python must return one result per segment');

    for (const result of results) {
      const label = JSON.stringify(result.segment);

      assert.equal(
        result.host_segments.length,
        1,
        `${label}: must be one host segment, got ${JSON.stringify(result.host_segments)}`,
      );
      assert.equal(result.host_segments[0][0], result.segment, `${label}: host segment text must be preserved`);

      assert.ok(
        result.max_chars >= 2048,
        `${label}: max_chars ${result.max_chars} must be at least the 2048 minimum`,
      );
      assert.equal(
        result.chunks.length,
        1,
        `${label}: VieNeu must emit one normalized chunk, got ${JSON.stringify(result.chunks)}`,
      );
      assert.deepEqual(
        result.gaps,
        [],
        `${label}: a single normalized chunk must have no gaps, got ${JSON.stringify(result.gaps)}`,
      );

      for (const chunk of result.chunks) {
        assert.match(
          chunk,
          /^[^.]*\.?$/u,
          `${label}: no "." may be inserted inside the normalized chunk (single trailing "." allowed): ${JSON.stringify(chunk)}`,
        );
      }
    }
  },
);
