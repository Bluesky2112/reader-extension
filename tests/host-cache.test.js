// Regression tests for TEXT2SPEAK-18: the native host's disk PCM cache and
// next-sentence pre-synthesis (lookahead prefetch).
//
// Layers:
//   * Static pins on host/tts_engine.py (DiskCache class, atomic os.replace).
//   * Runtime checks through the real interpreter found the same way the host
//     is installed (launcher -> READALOUD_PY -> PATH): cache_key, env cap,
//     DiskCache roundtrip/restart/LRU/clear safety, TtsEngine._pcm integration
//     with a fake tts.infer (no model/voices needed), SentencePrefetcher,
//     Host._run lookahead/cancel, and the cache_stats/clear_cache protocol.
//
// Every Python subprocess runs with LOCALAPPDATA pointed at a fresh temp dir,
// so the machine's real %LOCALAPPDATA%\ReadAloudLite\cache and host.log are
// never read or written. Runtime tests skip cleanly when Python is absent.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const HOST_DIR = path.join(ROOT, 'host');
const ENGINE_PATH = path.join(HOST_DIR, 'tts_engine.py');
const HOST_PATH = path.join(HOST_DIR, 'host.py');
const ENGINE = readFileSync(ENGINE_PATH, 'utf8');
const HOST = readFileSync(HOST_PATH, 'utf8');

// ---------------------------------------------------------------------------
// interpreter lookup (same order as tests/tts-engine.test.js)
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
const PYTHON = process.env.READALOUD_PY || launcher.READALOUD_PY || findPythonOnPath();

function probePython(source) {
  if (!PYTHON || !existsSync(PYTHON)) return false;
  const result = spawnSync(PYTHON, ['-c', source], {
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONNOUSERSITE: '1' },
    timeout: 30_000,
    windowsHide: true,
  });
  return !result.error && result.status === 0;
}

const PYTHON_OK = probePython('import sys; sys.stdout.write("ok")');
const SKIP_PYTHON = PYTHON_OK
  ? false
  : `python unavailable: ${PYTHON || `none (checked ${LAUNCHER} and PATH)`}`;
// host.py imports msvcrt at top-level (Windows-only stdio binary mode).
const SKIP_HOST =
  process.platform !== 'win32' ? 'host.py is Windows-only (imports msvcrt)' : SKIP_PYTHON;

// ---------------------------------------------------------------------------
// temp dirs + python runner (never touches the real user cache or host.log)
// ---------------------------------------------------------------------------

function tempDir(prefix = 't2s-cache-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort cleanup
  }
}

function buildEnv(overrides) {
  const env = {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONNOUSERSITE: '1',
  };
  // Never inherit a developer's READALOUD_CACHE_MB into a test subprocess.
  delete env.READALOUD_CACHE_MB;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

/** Run a Python snippet that reads JSON on stdin and prints JSON on stdout. */
function runPythonJson(source, payload, options = {}) {
  assert.ok(options.localAppData, 'test must point LOCALAPPDATA at a temp dir');
  const result = spawnSync(PYTHON, ['-u', '-c', source], {
    cwd: HOST_DIR,
    env: buildEnv({ LOCALAPPDATA: options.localAppData, ...(options.env || {}) }),
    input: Buffer.from(JSON.stringify(payload), 'utf8'),
    encoding: 'utf8',
    timeout: 90_000,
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

function assertSamplesClose(actual, expected, label = 'pcm') {
  assert.ok(Array.isArray(actual), `${label}: expected an array of samples`);
  assert.equal(actual.length, expected.length, `${label}: sample count`);
  actual.forEach((value, index) => {
    assert.ok(
      Number.isFinite(value) && Math.abs(value - expected[index]) <= 1e-6,
      `${label}[${index}]: expected ${expected[index]} ± 1e-6, got ${value}`,
    );
  });
}

/** Source of a top-level `class <name>` in Python source, up to a column-0 line. */
function pythonClass(source, name) {
  const lines = source.split(/\r?\n/u);
  const start = lines.findIndex((line) => new RegExp(`^class ${name}\\b`, 'u').test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^\S/u.test(lines[end])) end += 1;
  return lines.slice(start, end).join('\n');
}

// ---------------------------------------------------------------------------
// static source pins (no Python process)
// ---------------------------------------------------------------------------

test('tts_engine.py: DiskCache.put writes atomically through os.replace', () => {
  const diskCache = pythonClass(ENGINE, 'DiskCache');
  assert.ok(diskCache, 'host/tts_engine.py must define class DiskCache');
  assert.match(
    diskCache,
    /os\.replace\(\s*tmp\s*,\s*final\s*\)/u,
    'DiskCache.put must move its temp file into place with os.replace(tmp, final)',
  );
  assert.match(diskCache, /\.tmp/u, 'DiskCache.put must write to a .tmp file first');
});

// ---------------------------------------------------------------------------
// 1. cache_key
// ---------------------------------------------------------------------------

const KEY_SCRIPT = String.raw`
import json, os, re, sys
payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.path.insert(0, payload["host_dir"])
import tts_engine
voice = payload["voice"]
text = payload["text"]
k1 = tts_engine.cache_key(voice, text)
k2 = tts_engine.cache_key(voice, text)
other_voice = tts_engine.cache_key(payload["other_voice"], text)
other_text = tts_engine.cache_key(voice, payload["other_text"])
cache = tts_engine.DiskCache(payload["cache_dir"], max_bytes=1024)
p = cache.path_for(k1)
out = {
    "key": k1,
    "deterministic": k1 == k2,
    "is_lower_hex64": bool(re.fullmatch(r"[0-9a-f]{64}", k1)),
    "differs_voice": k1 != other_voice,
    "differs_text": k1 != other_text,
    "path": p,
    "basename": os.path.basename(p),
    "path_is_pcm": os.path.basename(p) == k1 + ".pcm",
    "path_has_text": (text.lower() in p.lower()),
    "path_has_voice": (voice.lower() in p.lower()),
}
sys.stdout.write(json.dumps(out))
`;

test('cache_key: 64 lowercase hex, deterministic, differs by voice/text and never names the text', { skip: SKIP_PYTHON }, () => {
  const tmp = tempDir();
  const cacheDir = path.join(tmp, 'cache');
  try {
    const r = runPythonJson(
      KEY_SCRIPT,
      {
        host_dir: HOST_DIR,
        voice: 'Adam bựa',
        text: 'Câu kiểm tra bí mật xyz.',
        other_voice: 'Ngọc Linh',
        other_text: 'Câu kiểm tra bí mật xyz. (khác)',
        cache_dir: cacheDir,
      },
      { localAppData: tmp },
    );
    assert.match(r.key, /^[0-9a-f]{64}$/u, 'cache_key must be 64 lowercase hex chars');
    assert.equal(r.is_lower_hex64, true);
    assert.equal(r.deterministic, true, 'cache_key must be deterministic');
    assert.equal(r.differs_voice, true, 'a different voice must produce a different key');
    assert.equal(r.differs_text, true, 'a different sentence must produce a different key');
    assert.equal(r.basename, `${r.key}.pcm`, 'path_for(key) must be <64hex>.pcm');
    assert.equal(r.path_is_pcm, true);
    assert.equal(path.dirname(r.path).toLowerCase(), cacheDir.toLowerCase(), 'path_for must live in the cache directory');
    assert.equal(r.path_has_text, false, 'the cache file path must never contain the sentence text');
    assert.equal(r.path_has_voice, false, 'the cache file path must never contain the voice id');
  } finally {
    removeDir(tmp);
  }
});

// ---------------------------------------------------------------------------
// 2. cache_max_bytes() env parsing + cache_dir_path()
// ---------------------------------------------------------------------------

const ENV_SCRIPT = String.raw`
import json, sys
payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.path.insert(0, payload["host_dir"])
import tts_engine
out = {
    "max_bytes": tts_engine.cache_max_bytes(),
    "cache_dir": tts_engine.cache_dir_path(),
    "constants": {
        "CACHE_DIR_NAME": tts_engine.CACHE_DIR_NAME,
        "CACHE_DISK_BYTES": tts_engine.CACHE_DISK_BYTES,
        "CACHE_ENV_MB": tts_engine.CACHE_ENV_MB,
        "CACHE_FORMAT_VERSION": tts_engine.CACHE_FORMAT_VERSION,
    },
}
sys.stdout.write(json.dumps(out))
`;

test('cache_max_bytes: READALOUD_CACHE_MB parsing falls back to 256 MB; cache_dir_path honours LOCALAPPDATA', { skip: SKIP_PYTHON }, () => {
  const tmp = tempDir();
  const cases = [
    [undefined, 268_435_456],
    ['1.5', 1_572_864],
    ['0', 0],
    ['-5', 268_435_456],
    ['abc', 268_435_456],
    ['inf', 268_435_456],
    ['nan', 268_435_456],
    ['', 268_435_456],
    ['   ', 268_435_456],
  ];
  try {
    const expectedDir = path.join(tmp, 'ReadAloudLite', 'cache');
    for (const [raw, expected] of cases) {
      const r = runPythonJson(
        ENV_SCRIPT,
        { host_dir: HOST_DIR },
        { localAppData: tmp, env: { READALOUD_CACHE_MB: raw } },
      );
      assert.equal(
        r.max_bytes,
        expected,
        `READALOUD_CACHE_MB=${raw === undefined ? '<unset>' : JSON.stringify(raw)} must map to ${expected}`,
      );
      assert.equal(
        path.normalize(r.cache_dir).toLowerCase(),
        path.normalize(expectedDir).toLowerCase(),
        'cache_dir_path() must be <LOCALAPPDATA>/ReadAloudLite/cache',
      );
      assert.deepEqual(r.constants, {
        CACHE_DIR_NAME: 'cache',
        CACHE_DISK_BYTES: 256 * 1024 * 1024,
        CACHE_ENV_MB: 'READALOUD_CACHE_MB',
        CACHE_FORMAT_VERSION: 1,
      });
    }
  } finally {
    removeDir(tmp);
  }
});

// ---------------------------------------------------------------------------
// 3. DiskCache roundtrip + restart hit + mtime touch + atomic (no .tmp left)
// ---------------------------------------------------------------------------

const ROUNDTRIP_SCRIPT = String.raw`
import json, os, sys, time
payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.path.insert(0, payload["host_dir"])
import tts_engine
cache_dir = payload["cache_dir"]
dc = tts_engine.DiskCache(cache_dir, max_bytes=1024 * 1024)
key = tts_engine.cache_key(payload["voice"], payload["text"])
data = b"\x00\x00\x80?\x00\x00\x00\xc0"
put = dc.put(key, data)
got = dc.get(key)
p = dc.path_for(key)
entries_after_put = sorted(os.listdir(cache_dir)) if os.path.isdir(cache_dir) else []
old = 1_000_000
os.utime(p, (old, old))
before = os.stat(p).st_mtime
got_again = dc.get(key)
after = os.stat(p).st_mtime
dc2 = tts_engine.DiskCache(cache_dir, max_bytes=1024 * 1024)
got_restart = dc2.get(key)
out = {
    "put": bool(put),
    "got_matches": got == data,
    "got_again_matches": got_again == data,
    "got_restart_matches": got_restart == data,
    "key": key,
    "basename": os.path.basename(p),
    "entries_after_put": entries_after_put,
    "temp_leftovers": [n for n in entries_after_put if n.endswith(".tmp")],
    "mtime_set_ok": before <= old + 2,
    "mtime_touched": after > before + 1,
    "mtime_recent": abs(after - time.time()) < 30,
    "file_size": os.path.getsize(p),
    "stats": dc2.stats(),
}
sys.stdout.write(json.dumps(out))
`;

test('DiskCache: roundtrip survives a new instance, get touches mtime, no temp file remains', { skip: SKIP_PYTHON }, () => {
  const tmp = tempDir();
  const cacheDir = path.join(tmp, 'cache');
  try {
    const data = Buffer.from([0x00, 0x00, 0x80, 0x3f, 0x00, 0x00, 0x00, 0xc0]);
    const r = runPythonJson(
      ROUNDTRIP_SCRIPT,
      { host_dir: HOST_DIR, cache_dir: cacheDir, voice: 'Adam bựa', text: 'Câu thử cache.' },
      { localAppData: tmp },
    );
    assert.equal(r.put, true, 'put must succeed');
    assert.equal(r.got_matches, true, 'get must return the stored bytes');
    assert.equal(r.got_again_matches, true);
    assert.equal(r.got_restart_matches, true, 'a fresh DiskCache instance on the same dir must see the bytes');
    assert.deepEqual(r.entries_after_put, [`${r.key}.pcm`], 'only the final <hash>.pcm file may remain after put');
    assert.deepEqual(r.temp_leftovers, [], 'no .tmp cache files may remain after put');
    assert.equal(r.basename, `${r.key}.pcm`);
    assert.equal(r.mtime_set_ok, true);
    assert.equal(r.mtime_touched, true, 'get() must touch the file mtime for LRU ordering');
    assert.equal(r.mtime_recent, true, 'get() must set the mtime to now');
    assert.equal(r.file_size, data.length);
    assert.deepEqual(r.stats, {
      bytes: data.length,
      files: 1,
      max_bytes: 1024 * 1024,
      enabled: true,
    });
  } finally {
    removeDir(tmp);
  }
});

// ---------------------------------------------------------------------------
// 4. invalid keys, oversized item, max_bytes=0 disables but clear still works
// ---------------------------------------------------------------------------

const INVALID_SCRIPT = String.raw`
import json, os, sys
payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.path.insert(0, payload["host_dir"])
import tts_engine

cache_bad = payload["cache_dir_bad"]
dc = tts_engine.DiskCache(cache_bad, max_bytes=1024)
invalid = []
for key in ["", "../x", "a" * 63, "A" * 64, "g" * 64, "a" * 65, None, 123]:
    invalid.append({
        "key": repr(key),
        "get_none": dc.get(key) is None,
        "put_false": dc.put(key, b"1234") is False,
    })
files_bad = sorted(os.listdir(cache_bad)) if os.path.isdir(cache_bad) else []

cache_over = payload["cache_dir_over"]
dc_over = tts_engine.DiskCache(cache_over, max_bytes=10)
key_over = tts_engine.cache_key("Adam", "over")
over_put = dc_over.put(key_over, b"x" * 11)
over_exists = os.path.exists(dc_over.path_for(key_over))
over_files = sorted(os.listdir(cache_over)) if os.path.isdir(cache_over) else []

cache_off = payload["cache_dir_off"]
os.makedirs(cache_off, exist_ok=True)
off_key = tts_engine.cache_key("Adam", "existing")
off_path = os.path.join(cache_off, off_key + ".pcm")
with open(off_path, "wb") as handle:
    handle.write(b"abcd")
dc_off = tts_engine.DiskCache(cache_off, max_bytes=0)
off_enabled = dc_off.enabled
off_get = dc_off.get(off_key)
off_put = dc_off.put(tts_engine.cache_key("Adam", "new"), b"efgh")
off_existing_still = os.path.exists(off_path)
off_new_written = os.path.exists(dc_off.path_for(tts_engine.cache_key("Adam", "new")))
off_stats = dc_off.stats()
off_clear = dc_off.clear()
off_cleared = not os.path.exists(off_path)

out = {
    "invalid": invalid,
    "files_bad": files_bad,
    "over_put_false": over_put is False,
    "over_exists": over_exists,
    "over_files": over_files,
    "off_enabled": off_enabled,
    "off_get_none": off_get is None,
    "off_put_false": off_put is False,
    "off_existing_still": off_existing_still,
    "off_new_written": off_new_written,
    "off_stats": off_stats,
    "off_clear": off_clear,
    "off_cleared": off_cleared,
}
sys.stdout.write(json.dumps(out))
`;

test('DiskCache: invalid keys rejected, oversized item not stored, max_bytes=0 disables reads/writes but clear still works', { skip: SKIP_PYTHON }, () => {
  const tmp = tempDir();
  try {
    const r = runPythonJson(
      INVALID_SCRIPT,
      {
        host_dir: HOST_DIR,
        cache_dir_bad: path.join(tmp, 'bad'),
        cache_dir_over: path.join(tmp, 'over'),
        cache_dir_off: path.join(tmp, 'off'),
      },
      { localAppData: tmp },
    );
    for (const entry of r.invalid) {
      assert.equal(entry.get_none, true, `get(${entry.key}) must return None for an invalid key`);
      assert.equal(entry.put_false, true, `put(${entry.key}) must return False for an invalid key`);
    }
    assert.deepEqual(r.files_bad, [], 'invalid keys must not create any cache file');
    assert.equal(r.over_put_false, true, 'an item larger than max_bytes must be refused');
    assert.equal(r.over_exists, false, 'an oversized item must not be stored');
    assert.deepEqual(r.over_files, []);

    assert.equal(r.off_enabled, false, 'max_bytes=0 must disable the DiskCache');
    assert.equal(r.off_get_none, true, 'max_bytes=0 must not read cache files');
    assert.equal(r.off_put_false, true, 'max_bytes=0 must not write cache files');
    assert.equal(r.off_existing_still, true, 'get on a disabled cache must leave existing files alone');
    assert.equal(r.off_new_written, false);
    assert.equal(r.off_stats.enabled, false);
    assert.equal(r.off_stats.max_bytes, 0);
    assert.deepEqual(r.off_clear, { files: 1, bytes: 4 }, 'clear() must still remove cache-owned files when disabled');
    assert.equal(r.off_cleared, true);
  } finally {
    removeDir(tmp);
  }
});

// ---------------------------------------------------------------------------
// 5. LRU eviction
// ---------------------------------------------------------------------------

const LRU_SCRIPT = String.raw`
import json, os, sys, time
payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.path.insert(0, payload["host_dir"])
import tts_engine
cache_dir = payload["cache_dir"]
max_bytes = 20
dc = tts_engine.DiskCache(cache_dir, max_bytes=max_bytes)
key_a = tts_engine.cache_key("Adam", "A")
key_b = tts_engine.cache_key("Adam", "B")
key_c = tts_engine.cache_key("Adam", "C")
data = b"0123456789"
put_a = dc.put(key_a, data)
os.utime(dc.path_for(key_a), (1_000_000, 1_000_000))
put_b = dc.put(key_b, data)
os.utime(dc.path_for(key_b), (1_000_200, 1_000_200))
got_a = dc.get(key_a)
time.sleep(0.02)
put_c = dc.put(key_c, data)
out = {
    "puts": [bool(put_a), bool(put_b), bool(put_c)],
    "got_a": got_a == data,
    "exists": {
        "a": os.path.exists(dc.path_for(key_a)),
        "b": os.path.exists(dc.path_for(key_b)),
        "c": os.path.exists(dc.path_for(key_c)),
    },
    "stats": dc.stats(),
    "files_list": sorted(os.listdir(cache_dir)),
}
sys.stdout.write(json.dumps(out))
`;

test('DiskCache: eviction removes the oldest untouched .pcm and keeps the just-written file', { skip: SKIP_PYTHON }, () => {
  const tmp = tempDir();
  try {
    const r = runPythonJson(
      LRU_SCRIPT,
      { host_dir: HOST_DIR, cache_dir: path.join(tmp, 'cache') },
      { localAppData: tmp },
    );
    assert.deepEqual(r.puts, [true, true, true]);
    assert.equal(r.got_a, true);
    assert.equal(r.exists.a, true, 'A was read (mtime touched) and must survive');
    assert.equal(r.exists.b, false, 'B was the oldest untouched entry and must be evicted');
    assert.equal(r.exists.c, true, 'C was just written and must survive');
    assert.deepEqual(r.stats, { bytes: 20, files: 2, max_bytes: 20, enabled: true });
    assert.equal(r.files_list.length, 2);
  } finally {
    removeDir(tmp);
  }
});

// ---------------------------------------------------------------------------
// 6. stats / missing directory
// ---------------------------------------------------------------------------

const STATS_SCRIPT = String.raw`
import json, os, sys
payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.path.insert(0, payload["host_dir"])
import tts_engine
missing = payload["missing_dir"]
dc_missing = tts_engine.DiskCache(missing, max_bytes=12345)
s0 = dc_missing.stats()
c0 = dc_missing.clear()
still_missing = not os.path.exists(missing)
ok_dir = payload["ok_dir"]
os.makedirs(ok_dir, exist_ok=True)
dc = tts_engine.DiskCache(ok_dir, max_bytes=12345)
key1 = tts_engine.cache_key("Adam", "one")
key2 = tts_engine.cache_key("Adam", "two")
p1 = dc.put(key1, b"x" * 7)
p2 = dc.put(key2, b"y" * 5)
s1 = dc.stats()
out = {
    "s0": s0,
    "c0": c0,
    "still_missing": still_missing,
    "s1": s1,
    "puts": [bool(p1), bool(p2)],
}
sys.stdout.write(json.dumps(out))
`;

test('DiskCache: stats totals/files/max/enabled; missing directory reports zeros and clear is a no-op', { skip: SKIP_PYTHON }, () => {
  const tmp = tempDir();
  try {
    const r = runPythonJson(
      STATS_SCRIPT,
      {
        host_dir: HOST_DIR,
        missing_dir: path.join(tmp, 'nested-missing', 'cache'),
        ok_dir: path.join(tmp, 'ok'),
      },
      { localAppData: tmp },
    );
    assert.deepEqual(r.s0, { bytes: 0, files: 0, max_bytes: 12345, enabled: true });
    assert.deepEqual(r.c0, { files: 0, bytes: 0 });
    assert.equal(r.still_missing, true, 'stats/clear must not create a missing cache directory');
    assert.deepEqual(r.puts, [true, true]);
    assert.deepEqual(r.s1, { bytes: 12, files: 2, max_bytes: 12345, enabled: true });
  } finally {
    removeDir(tmp);
  }
});

// ---------------------------------------------------------------------------
// 7. clear safety
// ---------------------------------------------------------------------------

const CLEAR_SCRIPT = String.raw`
import json, os, sys
payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.path.insert(0, payload["host_dir"])
import tts_engine
d = payload["cache_dir"]
os.makedirs(os.path.join(d, "sub"), exist_ok=True)
h1 = "a" * 64 + ".pcm"
h2 = "b" * 64 + ".123.tmp"
keep = "keep.txt"
extra_upper = "C" * 64 + ".pcm"
extra_suffix = "d" * 64 + ".pcm.bak"
files = {
    h1: b"1234",
    h2: b"abc",
    keep: b"hello",
    extra_upper: b"zz",
    extra_suffix: b"qq",
}
for name, content in files.items():
    with open(os.path.join(d, name), "wb") as handle:
        handle.write(content)
with open(os.path.join(d, "sub", "child.pcm"), "wb") as handle:
    handle.write(b"child")
dc = tts_engine.DiskCache(d, max_bytes=1024)
first = dc.clear()
remaining = sorted(os.listdir(d))
second = dc.clear()
out = {
    "first": first,
    "second": second,
    "remaining": remaining,
    "child_exists": os.path.exists(os.path.join(d, "sub", "child.pcm")),
    "child_content": open(os.path.join(d, "sub", "child.pcm"), "rb").read().decode("utf-8"),
    "keep_content": open(os.path.join(d, keep), "rb").read().decode("utf-8"),
}
sys.stdout.write(json.dumps(out))
`;

test('DiskCache.clear: removes only cache-owned files directly in the directory, never keep.txt or subdirs', { skip: SKIP_PYTHON }, () => {
  const tmp = tempDir();
  try {
    const r = runPythonJson(
      CLEAR_SCRIPT,
      { host_dir: HOST_DIR, cache_dir: path.join(tmp, 'cache') },
      { localAppData: tmp },
    );
    assert.deepEqual(r.first, { files: 2, bytes: 7 });
    assert.deepEqual(r.second, { files: 0, bytes: 0 }, 'a second clear must be a no-op');
    assert.deepEqual(
      r.remaining,
      ['C'.repeat(64) + '.pcm', 'd'.repeat(64) + '.pcm.bak', 'keep.txt', 'sub'].sort(),
      'only the two cache-owned files may be deleted; unrelated names and the subdirectory stay',
    );
    assert.equal(r.child_exists, true, 'sub/child.pcm must survive');
    assert.equal(r.child_content, 'child');
    assert.equal(r.keep_content, 'hello');
  } finally {
    removeDir(tmp);
  }
});

// ---------------------------------------------------------------------------
// 9. TtsEngine._pcm integration with a fake tts.infer (no model/voices)
// ---------------------------------------------------------------------------

const ENGINE_SCRIPT = String.raw`
import json, os, sys
payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.path.insert(0, payload["host_dir"])
import tts_engine

VOICE = payload["voice"]
TEXT = payload["text"]
OTHER_TEXT = payload["other_text"]
OTHER_VOICE = payload["other_voice"]
CORRUPT_TEXT = payload["corrupt_text"]
FOURTH_TEXT = payload["fourth_text"]

class FakeTts:
    sample_rate = 48000
    def __init__(self):
        self.calls = []
    def infer(self, text, **kwargs):
        self.calls.append({"text": text, "voice": kwargs.get("voice")})
        return [0.25, -0.5, 0.0, 0.125]

def samples(pcm):
    return [float(v) for v in pcm]

cache_dir = payload["cache_dir"]
os.makedirs(cache_dir, exist_ok=True)

# 1. first call synthesises and writes disk; second call is a RAM hit.
engine1 = tts_engine.TtsEngine(cache_dir=cache_dir, cache_bytes=1024 * 1024)
fake1 = FakeTts()
engine1._tts = fake1
pcm1 = engine1._pcm(TEXT, VOICE)
calls_after_first = len(fake1.calls)
pcm1b = engine1._pcm(TEXT, VOICE)
calls_after_second = len(fake1.calls)
key = tts_engine.cache_key(VOICE, TEXT)
entries1 = sorted(os.listdir(cache_dir))
disk_path = os.path.join(cache_dir, key + ".pcm")
disk_exists = os.path.isfile(disk_path)
disk_bytes = open(disk_path, "rb").read() if disk_exists else b""
stats1 = engine1.cache_stats()

# 2. restart hit: a fresh engine with NO model returns the cached PCM.
engine2 = tts_engine.TtsEngine(cache_dir=cache_dir, cache_bytes=1024 * 1024)
pcm2 = engine2._pcm(TEXT, VOICE)
loaded_after_hit = engine2.loaded
tts_is_none = engine2._tts is None
stats2 = engine2.cache_stats()
cleared = engine2.clear_cache()
stats3 = engine2.cache_stats()

# 3. corrupt cache file falls back to synthesis (non-fatal) and is rewritten valid.
engine3 = tts_engine.TtsEngine(cache_dir=cache_dir, cache_bytes=1024 * 1024)
fake3 = FakeTts()
engine3._tts = fake3
key3 = tts_engine.cache_key(VOICE, CORRUPT_TEXT)
os.makedirs(cache_dir, exist_ok=True)
with open(os.path.join(cache_dir, key3 + ".pcm"), "wb") as handle:
    handle.write(b"\x01\x02\x03")
pcm3 = engine3._pcm(CORRUPT_TEXT, VOICE)
corrupt_calls = len(fake3.calls)
rewritten = open(os.path.join(cache_dir, key3 + ".pcm"), "rb").read()

# 4. non-fatal cache failure: cache_dir is an existing FILE.
blocker = payload["blocker_path"]
with open(blocker, "wb") as handle:
    handle.write(b"not-a-directory")
engine4 = tts_engine.TtsEngine(cache_dir=blocker, cache_bytes=1024 * 1024)
fake4 = FakeTts()
engine4._tts = fake4
pcm4 = engine4._pcm(FOURTH_TEXT, VOICE)
blocker_calls = len(fake4.calls)
blocker_put = engine4._disk.put(tts_engine.cache_key(VOICE, "probe"), b"\x00\x00\x00\x00")
stats4 = engine4.cache_stats()
clear4 = engine4.clear_cache()

out = {
    "pcm1": samples(pcm1),
    "pcm1b": samples(pcm1b),
    "pcm2": samples(pcm2),
    "pcm3": samples(pcm3),
    "pcm4": samples(pcm4),
    "calls_after_first": calls_after_first,
    "calls_after_second": calls_after_second,
    "entries1": entries1,
    "key": key,
    "disk_exists": disk_exists,
    "disk_len": len(disk_bytes),
    "stats1": stats1,
    "loaded_after_hit": loaded_after_hit,
    "tts_is_none": tts_is_none,
    "stats2": stats2,
    "cleared": cleared,
    "stats3": stats3,
    "key_differs_text": tts_engine.cache_key(VOICE, TEXT) != tts_engine.cache_key(VOICE, OTHER_TEXT),
    "key_differs_voice": tts_engine.cache_key(VOICE, TEXT) != tts_engine.cache_key(VOICE, OTHER_VOICE),
    "corrupt_calls": corrupt_calls,
    "rewritten_len": len(rewritten),
    "rewritten_equals_expected": rewritten == tts_engine.TtsEngine._encode_pcm([0.25, -0.5, 0.0, 0.125]),
    "blocker_calls": blocker_calls,
    "blocker_put": bool(blocker_put),
    "stats4": stats4,
    "clear4": clear4,
    "blocker_content": open(blocker, "rb").read().decode("utf-8"),
}
sys.stdout.write(json.dumps(out))
`;

test('TtsEngine._pcm: disk hit survives restart without loading the model; corrupt/missing-dir cache is non-fatal', { skip: SKIP_PYTHON }, () => {
  const tmp = tempDir();
  try {
    const expected = [0.25, -0.5, 0.0, 0.125];
    const r = runPythonJson(
      ENGINE_SCRIPT,
      {
        host_dir: HOST_DIR,
        cache_dir: path.join(tmp, 'cache'),
        blocker_path: path.join(tmp, 'cache-blocker-file'),
        voice: 'Adam bựa',
        text: 'Câu một kiểm tra.',
        other_text: 'Câu khác.',
        other_voice: 'Ngọc Linh',
        corrupt_text: 'Câu hỏng.',
        fourth_text: 'Câu bị chặn.',
      },
      { localAppData: tmp },
    );

    // 1. first synth: one infer call, one disk file, 64-hex .pcm name with no text/voice.
    assertSamplesClose(r.pcm1, expected, 'pcm1');
    assertSamplesClose(r.pcm1b, expected, 'pcm1b');
    assert.equal(r.calls_after_first, 1, 'first _pcm must call tts.infer exactly once');
    assert.equal(r.calls_after_second, 1, 'second _pcm on the same engine must be a RAM cache hit');
    assert.deepEqual(r.entries1, [`${r.key}.pcm`], 'exactly one <hash>.pcm file must be written');
    assert.match(r.key, /^[0-9a-f]{64}$/u);
    assert.equal(r.entries1[0].includes('Câu một'), false, 'cache file name must not contain the sentence text');
    assert.equal(r.entries1[0].includes('Adam bựa'), false, 'cache file name must not contain the voice id');
    assert.equal(r.disk_exists, true);
    assert.equal(r.disk_len, 16, 'raw float32 PCM: 4 samples x 4 bytes, no WAV header');
    assert.deepEqual(r.stats1, { bytes: 16, files: 1, max_bytes: 1024 * 1024, enabled: true });

    // 2. restart hit: fresh engine with no model returns the cached PCM, loaded stays false.
    assertSamplesClose(r.pcm2, expected, 'pcm2 (restart hit)');
    assert.equal(r.loaded_after_hit, false, 'a disk cache hit must not load the model');
    assert.equal(r.tts_is_none, true, 'a disk cache hit must not touch engine._tts');
    assert.deepEqual(r.stats2, { bytes: 16, files: 1, max_bytes: 1024 * 1024, enabled: true });
    assert.deepEqual(r.cleared, { files: 1, bytes: 16 }, 'clear_cache() must report the removed cache file');
    assert.deepEqual(r.stats3, { bytes: 0, files: 0, max_bytes: 1024 * 1024, enabled: true });
    assert.equal(r.key_differs_text, true, 'a different sentence must be a different cache key');
    assert.equal(r.key_differs_voice, true, 'a different voice must be a different cache key');

    // 3. corrupt cache file: falls back to synthesis without raising and rewrites a valid file.
    assertSamplesClose(r.pcm3, expected, 'pcm3 (corrupt fallback)');
    assert.equal(r.corrupt_calls, 1, 'a corrupt cache file must fall back to tts.infer');
    assert.equal(r.rewritten_len, 16, 'the corrupt file must be rewritten with valid PCM');
    assert.equal(r.rewritten_equals_expected, true, 'rewritten bytes must be raw LE float32 PCM');

    // 4. cache_dir is an existing file: non-fatal, synthesis still succeeds.
    assertSamplesClose(r.pcm4, expected, 'pcm4 (blocked cache dir)');
    assert.equal(r.blocker_calls, 1);
    assert.equal(r.blocker_put, false, 'put into a non-directory cache path must return False');
    assert.deepEqual(r.stats4, { bytes: 0, files: 0, max_bytes: 1024 * 1024, enabled: true });
    assert.deepEqual(r.clear4, { files: 0, bytes: 0 });
    assert.equal(r.blocker_content, 'not-a-directory', 'the blocking file must not be touched or deleted');
  } finally {
    removeDir(tmp);
  }
});

// ---------------------------------------------------------------------------
// 10a. SentencePrefetcher unit behavior
// ---------------------------------------------------------------------------

const PREFETCH_SCRIPT = String.raw`
import json, os, sys, threading, time
payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.path.insert(0, payload["host_dir"])
import host as host_mod

result = {}

# 1. order / final flags: only the last frame of the last sentence is final.
sentences = [("s1", 0), ("s2", 100), ("s3", 200)]
def frames_for(index, sentence, pause):
    return [sentence + "-a", sentence + "-b", sentence + "-c"]
pf = host_mod.SentencePrefetcher(sentences, frames_for, lambda: False)
pf.start()
items = list(pf.items())
pf.stop()
expected = []
for i, (s, _) in enumerate(sentences):
    for j, suffix in enumerate(["-a", "-b", "-c"]):
        expected.append((s + suffix, bool(i == len(sentences) - 1 and j == 2)))
result["order_ok"] = [(w, bool(f)) for w, f in items] == expected
result["items"] = [(w, bool(f)) for w, f in items]
result["threads_after_order"] = [t.name for t in threading.enumerate() if t.is_alive() and t.name == "tts-prefetch"]

# 2. a producer exception propagates out of items() as the same error type.
class BoomError(Exception):
    pass
def failing_frames(index, sentence, pause):
    if index == 1:
        raise BoomError("boom")
    return [sentence + "-only"]
pf2 = host_mod.SentencePrefetcher([("s1", 0), ("s2", 0)], failing_frames, lambda: False)
pf2.start()
got2 = []
caught = None
caught_name = None
try:
    for wav, final in pf2.items():
        got2.append((wav, bool(final)))
except BoomError as error:
    caught = str(error)
except Exception as error:
    caught_name = type(error).__name__
finally:
    pf2.stop()
result["error"] = {
    "caught": caught,
    "caught_name": caught_name,
    "got": got2,
    "threads": [t.name for t in threading.enumerate() if t.is_alive() and t.name == "tts-prefetch"],
}

# 3. should_stop mid-stream ends items() promptly without waiting for the blocked producer.
started = threading.Event()
release = threading.Event()
def slow(index, sentence, pause):
    if index >= 1:
        started.set()
        release.wait(10)
    return [sentence + "-1", sentence + "-2"]
cancel = threading.Event()
pf3 = host_mod.SentencePrefetcher([("s1", 0), ("s2", 0), ("s3", 0)], slow, cancel.is_set)
pf3.start()
try:
    it = pf3.items()
    first = next(it)
    started_in_time = started.wait(5)
    cancel.set()
    t0 = time.time()
    rest = list(it)
    cancel_elapsed = time.time() - t0
    release.set()
    t1 = time.time()
    pf3.stop()
    stop_elapsed = time.time() - t1
finally:
    release.set()
    pf3.stop()
result["cancel"] = {
    "first": (first[0], bool(first[1])),
    "started": started_in_time,
    "rest": [(w, bool(f)) for w, f in rest],
    "cancel_elapsed": cancel_elapsed,
    "stop_elapsed": stop_elapsed,
    "threads": [t.name for t in threading.enumerate() if t.is_alive() and t.name == "tts-prefetch"],
}
sys.stdout.write(json.dumps(result))
`;

test('SentencePrefetcher: ordered (wav, final) items, propagates producer errors, stops promptly without lingering thread', { skip: SKIP_HOST }, () => {
  const tmp = tempDir();
  try {
    const r = runPythonJson(PREFETCH_SCRIPT, { host_dir: HOST_DIR }, { localAppData: tmp });

    assert.equal(r.order_ok, true, 'items() must yield every frame in sentence order with final only on the very last frame');
    assert.equal(r.items.length, 9);
    assert.equal(r.items.at(-1)[1], true);
    assert.deepEqual(r.items.filter(([, final]) => final).length, 1);
    assert.deepEqual(r.threads_after_order, [], 'no tts-prefetch thread may stay alive after stop()');

    assert.equal(r.error.caught, 'boom', 'a producer error must propagate from items() as the same error type');
    assert.equal(r.error.caught_name, null, 'the original error type must be raised, not a wrapping type');
    assert.deepEqual(r.error.got, [['s1-only', false]], 'frames produced before the error are still yielded');
    assert.deepEqual(r.error.threads, [], 'no tts-prefetch thread may stay alive after an error');

    assert.equal(r.cancel.first[0], 's1-1');
    assert.equal(r.cancel.started, true, 'the producer must have reached sentence 2');
    assert.deepEqual(r.cancel.rest, [], 'after should_stop, items() must stop yielding immediately');
    assert.ok(r.cancel.cancel_elapsed < 2.0, `items() must stop promptly on should_stop (took ${r.cancel.cancel_elapsed}s)`);
    assert.ok(r.cancel.stop_elapsed < 5.0, `stop() must join promptly once the producer is released (took ${r.cancel.stop_elapsed}s)`);
    assert.deepEqual(r.cancel.threads, [], 'stop() must leave no tts-prefetch thread alive');
  } finally {
    removeDir(tmp);
  }
});

// ---------------------------------------------------------------------------
// 10b. Host._run lookahead + first frame not delayed by prefetch
// ---------------------------------------------------------------------------

const RUN_LOOKAHEAD_SCRIPT = String.raw`
import base64, json, os, sys, threading, time
payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.path.insert(0, payload["host_dir"])
import host as host_mod

TEXT = payload["text"]
SECOND_PREFIX = payload["second_prefix"]
VOICE = payload["voice"]
REQUEST_ID = payload["request_id"]

lock = threading.Lock()
started_sentences = []
second_started = threading.Event()
release_second = threading.Event()
first_frame_blocked = threading.Event()
release_first = threading.Event()
delivered = []
delivered_lock = threading.Lock()

class FakeEngine:
    def __init__(self):
        self.last_voice = ""
    def sentence_frames(self, sentence, pause, voice_id):
        with lock:
            started_sentences.append(sentence)
        if sentence.strip().startswith(SECOND_PREFIX):
            second_started.set()
            release_second.wait(10)
        yield ("WAV:" + sentence).encode("utf-8")

class BlockingWriter:
    def send(self, frame):
        is_audio = bool(frame.get("audio_b64"))
        if is_audio and not first_frame_blocked.is_set():
            first_frame_blocked.set()
            release_first.wait(10)
        with delivered_lock:
            delivered.append(dict(frame))

engine = FakeEngine()
writer = BlockingWriter()
host_obj = host_mod.Host(writer, engine)
job = host_mod.Job(REQUEST_ID, TEXT, VOICE, 1.0, None)
errors = []
def run_job():
    try:
        host_obj._run(job)
    except BaseException as error:
        errors.append(type(error).__name__ + ": " + str(error))

thread = threading.Thread(target=run_job, name="test-run", daemon=True)
thread.start()
ok_blocked = False
ok_second = False
delivered_while_blocked = 0
delivered_before_second_release = 0
frames_before_second_release = []
second_still_blocked = False
try:
    ok_blocked = first_frame_blocked.wait(5)
    ok_second = second_started.wait(5) if ok_blocked else False
    with delivered_lock:
        delivered_while_blocked = len(delivered)
    release_first.set()
    deadline = time.time() + 5
    while time.time() < deadline:
        with delivered_lock:
            if len(delivered) >= 1:
                break
        time.sleep(0.01)
    with delivered_lock:
        delivered_before_second_release = len(delivered)
        frames_before_second_release = [dict(f) for f in delivered]
    second_still_blocked = not release_second.is_set()
    release_second.set()
    thread.join(10)
finally:
    release_first.set()
    release_second.set()
    thread.join(5)

joined = not thread.is_alive()
time.sleep(0.05)
with delivered_lock:
    final_delivered = [dict(f) for f in delivered]
with lock:
    started_copy = list(started_sentences)
out = {
    "ok_blocked": ok_blocked,
    "ok_second": ok_second,
    "delivered_while_blocked": delivered_while_blocked,
    "delivered_before_second_release": delivered_before_second_release,
    "frames_before_second_release": frames_before_second_release,
    "second_still_blocked": second_still_blocked,
    "delivered": final_delivered,
    "started": started_copy,
    "errors": errors,
    "joined": joined,
    "job_finished": bool(job.finished),
    "alive_prefetch": [t.name for t in threading.enumerate() if t.is_alive() and t.name == "tts-prefetch"],
    "watchdog_none": host_obj._watchdog is None,
    "request_id": REQUEST_ID,
}
sys.stdout.write(json.dumps(out))
`;

test('Host._run: sentence 1 frame 0 is sent while sentence 2 synthesis runs (lookahead) and all frames end final/done', { skip: SKIP_HOST }, () => {
  const tmp = tempDir();
  try {
    const r = runPythonJson(
      RUN_LOOKAHEAD_SCRIPT,
      {
        host_dir: HOST_DIR,
        text: 'Câu một. Câu hai.',
        second_prefix: 'Câu hai',
        voice: 'Adam bựa',
        request_id: 'job-prefetch',
      },
      { localAppData: tmp },
    );

    assert.deepEqual(r.errors, [], `job thread must not raise: ${JSON.stringify(r.errors)}`);
    assert.equal(r.ok_blocked, true, 'writer must see the first audio frame');
    assert.equal(r.ok_second, true, 'sentence 2 synthesis must start while the writer is still blocking frame 0');
    assert.equal(r.delivered_while_blocked, 0, 'frame 0 is still blocked inside writer.send at that point');
    assert.equal(r.second_still_blocked, true);
    assert.equal(r.delivered_before_second_release, 1, 'frame 0 must be delivered while sentence 2 is still blocked');
    assert.equal(r.frames_before_second_release.length, 1);

    assert.equal(r.started.length, 2, 'the passage must split into two sentences');
    assert.ok(r.started[0].startsWith('Câu một'), `first sentence: ${JSON.stringify(r.started[0])}`);
    assert.ok(r.started[1].startsWith('Câu hai'), `second sentence: ${JSON.stringify(r.started[1])}`);

    const early = r.frames_before_second_release[0];
    assert.equal(early.seq, 0);
    assert.equal(Boolean(early.final), false);
    assert.equal(early.sample_rate, 48_000);
    assert.equal(
      Buffer.from(early.audio_b64, 'base64').toString('utf8'),
      `WAV:${r.started[0]}`,
      'frame 0 must carry the first sentence audio',
    );

    assert.equal(r.delivered.length, 3, 'expected two audio frames then the done frame');
    const [frame0, frame1, done] = r.delivered;
    assert.equal(frame0.ok, true);
    assert.equal(frame0.request_id, 'job-prefetch');
    assert.equal(frame0.seq, 0);
    assert.equal(frame0.final, false);
    assert.equal(frame0.sample_rate, 48_000);
    assert.equal(Boolean(frame0.audio_b64), true);
    assert.equal(frame1.ok, true);
    assert.equal(frame1.request_id, 'job-prefetch');
    assert.equal(frame1.seq, 1);
    assert.equal(frame1.final, true, 'final must be true only on the last frame of the last sentence');
    assert.equal(frame1.sample_rate, 48_000);
    assert.equal(
      Buffer.from(frame1.audio_b64, 'base64').toString('utf8'),
      `WAV:${r.started[1]}`,
      'frame 1 must carry the second sentence audio',
    );
    assert.deepEqual(done, { ok: true, request_id: 'job-prefetch', done: true });
    assert.equal(r.joined, true, 'the job thread must finish');
    assert.equal(r.job_finished, true);
    assert.deepEqual(r.alive_prefetch, [], 'no tts-prefetch thread may remain after the job');
    assert.equal(r.watchdog_none, true, 'the per-sentence watchdog must be disarmed after the job');
  } finally {
    removeDir(tmp);
  }
});

// ---------------------------------------------------------------------------
// 10c. Host._run stop / cancel and supersede
// ---------------------------------------------------------------------------

const RUN_CANCEL_SCRIPT = String.raw`
import base64, json, os, sys, threading, time
payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.path.insert(0, payload["host_dir"])
import host as host_mod

TEXT = payload["text"]
SECOND_PREFIX = payload["second_prefix"]
VOICE = payload["voice"]

def run_scenario(request_id, cancel_reason):
    lock = threading.Lock()
    started = []
    second_started = threading.Event()
    release_second = threading.Event()
    delivered = []
    delivered_lock = threading.Lock()

    class FakeEngine:
        def __init__(self):
            self.last_voice = ""
        def sentence_frames(self, sentence, pause, voice_id):
            with lock:
                started.append(sentence)
            if sentence.strip().startswith(SECOND_PREFIX):
                second_started.set()
                release_second.wait(10)
            yield ("WAV:" + sentence).encode("utf-8")

    class CaptureWriter:
        def send(self, frame):
            with delivered_lock:
                delivered.append(dict(frame))

    engine = FakeEngine()
    writer = CaptureWriter()
    host_obj = host_mod.Host(writer, engine)
    job = host_mod.Job(request_id, TEXT, VOICE, 1.0, None)
    errors = []
    def run_job():
        try:
            host_obj._run(job)
        except BaseException as error:
            errors.append(type(error).__name__ + ": " + str(error))
    thread = threading.Thread(target=run_job, name="test-cancel-" + request_id, daemon=True)
    thread.start()
    started_ok = False
    elapsed = None
    try:
        started_ok = second_started.wait(5)
        cancel_at = time.time()
        job.cancel(cancel_reason)
        release_second.set()
        thread.join(10)
        elapsed = time.time() - cancel_at
    finally:
        release_second.set()
        thread.join(5)
    joined = not thread.is_alive()
    time.sleep(0.05)
    with delivered_lock:
        frames = [dict(f) for f in delivered]
    with lock:
        started_copy = list(started)
    audio_texts = []
    for frame in frames:
        if frame.get("audio_b64"):
            audio_texts.append(base64.b64decode(frame["audio_b64"]).decode("utf-8"))
    return {
        "started_ok": started_ok,
        "started": started_copy,
        "errors": errors,
        "joined": joined,
        "elapsed": elapsed,
        "job_finished": bool(job.finished),
        "cancel_reason": job.cancel_reason,
        "frames": frames,
        "audio_texts": audio_texts,
        "alive_prefetch": [t.name for t in threading.enumerate() if t.is_alive() and t.name == "tts-prefetch"],
        "watchdog_none": host_obj._watchdog is None,
        "request_id": request_id,
    }

out = {
    "cancelled": run_scenario(payload["cancelled_request_id"], "CANCELLED"),
    "superseded": run_scenario(payload["superseded_request_id"], "SUPERSEDED"),
}
sys.stdout.write(json.dumps(out))
`;

test('Host._run: cancel mid-prefetch sends CANCELLED with no sentence 2/3 audio; supersede closes silently', { skip: SKIP_HOST }, () => {
  const tmp = tempDir();
  try {
    const r = runPythonJson(
      RUN_CANCEL_SCRIPT,
      {
        host_dir: HOST_DIR,
        text: 'Câu một. Câu hai. Câu ba.',
        second_prefix: 'Câu hai',
        voice: 'Adam bựa',
        cancelled_request_id: 'job-cancel',
        superseded_request_id: 'job-supersede',
      },
      { localAppData: tmp },
    );

    const cancelled = r.cancelled;
    assert.deepEqual(cancelled.errors, []);
    assert.equal(cancelled.started_ok, true, 'the producer must reach sentence 2 before cancel');
    assert.equal(cancelled.started.length, 2, `sentence 3 must never start: ${JSON.stringify(cancelled.started)}`);
    assert.ok(cancelled.started[0].startsWith('Câu một'));
    assert.ok(cancelled.started[1].startsWith('Câu hai'));
    assert.equal(cancelled.started.some((s) => s.startsWith('Câu ba')), false, 'sentence 3 must never be synthesised');
    assert.equal(cancelled.cancel_reason, 'CANCELLED');
    assert.equal(cancelled.joined, true, 'the job thread must finish promptly');
    assert.ok(cancelled.elapsed !== null && cancelled.elapsed < 5, `cancel took too long: ${cancelled.elapsed}`);
    assert.equal(cancelled.job_finished, true);
    assert.deepEqual(cancelled.alive_prefetch, [], 'no tts-prefetch thread may remain after cancel');
    assert.equal(cancelled.watchdog_none, true);

    const cancelFrames = cancelled.frames;
    const cancelErrors = cancelFrames.filter((frame) => frame.ok === false);
    assert.equal(cancelErrors.length, 1, 'exactly one CANCELLED error frame must be sent');
    assert.equal(cancelFrames.at(-1).ok, false, 'the CANCELLED frame must be the last frame');
    assert.equal(cancelFrames.at(-1).request_id, 'job-cancel');
    assert.equal(cancelFrames.at(-1).error?.code, 'CANCELLED');
    const cancelAudio = cancelFrames.filter((frame) => frame.audio_b64);
    assert.ok(cancelAudio.length <= 1, `no audio frame after sentence 1 may be sent: ${cancelAudio.length}`);
    for (const frame of cancelAudio) {
      assert.equal(frame.seq, 0);
      assert.equal(frame.final, false);
      assert.equal(Boolean(frame.request_id === 'job-cancel'), true);
    }
    for (const text of cancelled.audio_texts) {
      assert.equal(text, `WAV:${cancelled.started[0]}`, 'only sentence 1 audio may have been sent');
      assert.equal(/Câu hai|Câu ba/u.test(text), false, 'no audio for sentence 2 or 3 may be sent');
    }

    const superseded = r.superseded;
    assert.deepEqual(superseded.errors, []);
    assert.equal(superseded.started_ok, true);
    assert.equal(superseded.started.length, 2, 'sentence 3 must never start after supersede');
    assert.equal(superseded.started.some((s) => s.startsWith('Câu ba')), false);
    assert.equal(superseded.cancel_reason, 'SUPERSEDED');
    assert.equal(superseded.joined, true);
    assert.ok(superseded.elapsed !== null && superseded.elapsed < 5, `supersede took too long: ${superseded.elapsed}`);
    assert.equal(superseded.job_finished, true);
    assert.deepEqual(superseded.alive_prefetch, [], 'no tts-prefetch thread may remain after supersede');
    assert.equal(superseded.watchdog_none, true);
    assert.equal(
      superseded.frames.filter((frame) => frame.ok === false).length,
      0,
      'a superseded job must close silently (no error frame)',
    );
    const superAudio = superseded.frames.filter((frame) => frame.audio_b64);
    assert.ok(superAudio.length <= 1);
    for (const frame of superAudio) {
      assert.equal(frame.request_id, 'job-supersede');
      assert.equal(frame.final, false);
    }
    for (const text of superseded.audio_texts) {
      assert.equal(/Câu hai|Câu ba/u.test(text), false, 'no audio for sentence 2 or 3 may be sent');
    }
  } finally {
    removeDir(tmp);
  }
});

// ---------------------------------------------------------------------------
// 10d. Host.handle: cache_stats / clear_cache protocol
// ---------------------------------------------------------------------------

const PROTOCOL_SCRIPT = String.raw`
import json, os, sys, threading
payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.path.insert(0, payload["host_dir"])
import host as host_mod
import tts_engine

class CaptureWriter:
    def __init__(self):
        self.sent = []
        self.lock = threading.Lock()
    def send(self, frame):
        with self.lock:
            self.sent.append(dict(frame))

cache_dir = payload["cache_dir"]
engine = tts_engine.TtsEngine(cache_dir=cache_dir, cache_bytes=1024)
key = tts_engine.cache_key(payload["voice"], payload["text"])
preseed_ok = engine._disk.put(key, b"\x00\x00\x80?")
writer = CaptureWriter()
host_obj = host_mod.Host(writer, engine)
host_obj.handle({"type": "cache_stats", "request_id": "c1"})
host_obj.handle({"type": "clear_cache", "request_id": "c2"})
host_obj.handle({"type": "cache_stats", "request_id": "c3"})

class FailingEngine:
    def cache_stats(self):
        raise RuntimeError("stats boom")
    def clear_cache(self):
        raise RuntimeError("clear boom")

writer2 = CaptureWriter()
host2 = host_mod.Host(writer2, FailingEngine())
host2.handle({"type": "cache_stats", "request_id": "c4"})
host2.handle({"type": "clear_cache", "request_id": "c5"})

out = {
    "preseed_ok": bool(preseed_ok),
    "frames": writer.sent,
    "failing_frames": writer2.sent,
    "model_loaded": bool(engine.loaded),
    "host_threads": [t.name for t in threading.enumerate() if t.is_alive() and t.name in ("tts-worker", "tts-watchdog", "tts-prefetch")],
}
sys.stdout.write(json.dumps(out))
`;

test('Host.handle: cache_stats/clear_cache reply from the disk cache and stay ok:true when the cache raises', { skip: SKIP_HOST }, () => {
  const tmp = tempDir();
  try {
    const r = runPythonJson(
      PROTOCOL_SCRIPT,
      {
        host_dir: HOST_DIR,
        cache_dir: path.join(tmp, 'cache'),
        voice: 'Adam bựa',
        text: 'xin chào',
      },
      { localAppData: tmp },
    );
    assert.equal(r.preseed_ok, true);
    assert.deepEqual(r.frames, [
      {
        ok: true,
        request_id: 'c1',
        cache_bytes: 4,
        cache_files: 1,
        cache_max_bytes: 1024,
        cache_enabled: true,
      },
      { ok: true, request_id: 'c2', cleared_bytes: 4, cleared_files: 1 },
      {
        ok: true,
        request_id: 'c3',
        cache_bytes: 0,
        cache_files: 0,
        cache_max_bytes: 1024,
        cache_enabled: true,
      },
    ]);
    assert.deepEqual(r.failing_frames, [
      {
        ok: true,
        request_id: 'c4',
        cache_bytes: 0,
        cache_files: 0,
        cache_max_bytes: 0,
        cache_enabled: false,
      },
      { ok: true, request_id: 'c5', cleared_bytes: 0, cleared_files: 0 },
    ], 'cache failures must reply ok:true with zeroed values, never a new error code');
    assert.equal(r.model_loaded, false, 'cache protocol must not load the model');
    assert.deepEqual(r.host_threads, [], 'cache protocol must not spawn worker/watchdog/prefetch threads');
  } finally {
    removeDir(tmp);
  }
});
