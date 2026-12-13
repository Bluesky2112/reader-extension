"""VieNeu v3 Turbo wrapper for the Read Aloud Lite native host.

The host is a *thin* adapter over the user's own local stack (``vieneu`` 3.8.5 +
``onnxruntime`` on CPU). It knows nothing about browsers, tabs or storage: it
loads the model from disk, turns text into 16-bit mono 48 kHz WAV bytes, and
keeps a small LRU cache of synthesised sentences.

Design rules enforced here:

* **Lazy, single model load.** ``load()`` is the only place that touches the
  model; it is lock-protected so a ``warm`` racing the first ``speak`` loads
  exactly once.
* **No network.** Snapshot directories are resolved by glob from
  ``READALOUD_MODEL`` and ``HF_HOME`` is pointed at it, so huggingface_hub
  resolves artifacts from that local cache. ``HF_HUB_OFFLINE=1`` is set as a
  belt-and-braces guard (the launcher sets it too).
* **Punctuation is preserved** in the text handed to the model, and each
  sentence is padded with real silence (comma/semicolon/dash 150 ms, ``.!?…``
  420 ms, newline 600 ms) so the pause is audible across frame boundaries.
* **Frames must fit Chrome.** A host -> browser frame is capped at 1 MB, so any
  WAV whose base64 exceeds ``FRAME_SAFE_B64`` is split at a word boundary and
  re-synthesised in halves.
* **Never** ``subprocess``/``os.system``: the model runs in-process.
"""

from __future__ import annotations

import glob
import io
import json
import os
import re
import sys
import threading
import time
from collections import OrderedDict
from pathlib import Path

SAMPLE_RATE = 48_000
DEFAULT_VOICE = "Adam bựa"
DEFAULT_MODEL = "vieneu-v3-turbo"

# Hard protocol ceilings (see docs/native-host-packaging.md §3).
MAX_TEXT = 20_000
MAX_SENTENCE = 90
FRAME_SAFE_B64 = 800_000  # 4/3 * 600 kB of WAV: comfortably below Chrome's 1 MB

# Tail silence per punctuation class, in milliseconds.
PAUSE_COMMA = 150
PAUSE_STOP = 420
PAUSE_NEWLINE = 600

CACHE_ITEMS = 64
CACHE_BYTES = 128 * 1024 * 1024

CLOSE_PUNCT = ",;:\u2014\u2013"  # , ; : — –
STOP_PUNCT = ".!?\u2026"  # . ! ? …

_SENTENCE_BOUNDARY = re.compile(
    r"(?:(?<=[.!?\u2026])\s+)|(?:(?<=[,;:\u2014\u2013])\s+)|(?:\n+)"
)
_SPACE_RUN = re.compile(r"[ \t\f\v]+")
_NEWLINE_RUN = re.compile(r"\n{2,}")

# Backbone / codec snapshot globs. Resolved at runtime: never hardcode SHAs.
_BACKBONE_GLOB = os.path.join(
    "hub", "models--pnnbao-ump--VieNeu-TTS-v3-Turbo", "snapshots", "*", "onnx_update"
)
_CODEC_GLOB = os.path.join(
    "hub", "models--OpenMOSS-Team--MOSS-Audio-Tokenizer-Nano-ONNX", "snapshots", "*"
)


class EngineError(Exception):
    """Error carrying a protocol error code and a user-facing (Vietnamese) message."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def log_dir() -> str:
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(base, "ReadAloudLite")


def log(message: str) -> None:
    """Append one metadata line to %LOCALAPPDATA%\\ReadAloudLite\\host.log.

    Only request ids, lengths, voice ids, timings and error codes go in here -
    never the text being spoken (docs/native-host-packaging.md §10).
    """
    try:
        directory = log_dir()
        os.makedirs(directory, exist_ok=True)
        path = os.path.join(directory, "host.log")
        try:
            if os.path.getsize(path) > 2 * 1024 * 1024:
                os.replace(path, path + ".1")
        except OSError:
            pass
        with open(path, "a", encoding="utf-8") as handle:
            handle.write("%s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S"), message))
    except OSError:
        pass


_log = log


def launcher_defaults(path: str | None = None) -> dict:
    """Read the `set "NAME=VALUE"` pairs out of `launcher.cmd`.

    `install.ps1` generates the launcher from the installer arguments, so it is
    the single place that knows where this machine keeps the venv/model/voices.
    Falling back to it means `python host.py` and `_smoke.py` behave exactly like
    the browser-spawned host (environment variables always win).
    """
    launcher = path or os.path.join(os.path.dirname(os.path.abspath(__file__)), "launcher.cmd")
    values: dict = {}
    try:
        with open(launcher, "r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                text = line.strip()
                if not text.lower().startswith("set "):
                    continue
                body = text[4:].strip()
                if body.startswith('"'):
                    body = body[1:]
                if body.endswith('"'):
                    body = body[:-1]
                name, sep, value = body.partition("=")
                if not sep:
                    continue
                name = name.strip().upper()
                if not name.startswith(("READALOUD_", "HF_", "TRANSFORMERS_")):
                    continue
                values[name] = os.path.expandvars(value.strip())
    except OSError:
        pass
    return values


# ---------------------------------------------------------------------------
# Text handling (mirror of the old lib/text.js boundaries, punctuation kept)
# ---------------------------------------------------------------------------


def normalize_text(text: str) -> str:
    """Collapse whitespace like the extension does, keeping a single newline hint."""
    value = str(text or "").replace("\u00a0", " ").replace("\r\n", "\n").replace("\r", "\n")
    value = _SPACE_RUN.sub(" ", value)
    value = _NEWLINE_RUN.sub("\n", value)
    return value.strip()


def _pause_for(text: str, match: re.Match) -> int:
    """Pause that the boundary `match` in `text` should produce."""
    if "\n" in match.group(0):
        return PAUSE_NEWLINE
    index = match.start() - 1
    if index < 0:
        return 0
    char = text[index]
    if char in STOP_PUNCT:
        return PAUSE_STOP
    if char in CLOSE_PUNCT:
        return PAUSE_COMMA
    return 0


def _soft_split(segment: str, pause: int, max_chars: int) -> list[tuple[str, int]]:
    """Split an over-long segment at spaces (never inside a word)."""
    if len(segment) <= max_chars:
        return [(segment, pause)]

    pieces: list[tuple[str, int]] = []
    remaining = segment
    while len(remaining) > max_chars:
        cut = remaining.rfind(" ", 0, max_chars + 1)
        if cut <= 0:
            # No space inside the window: prefer the next space, else give up and
            # keep the (single, huge) word intact rather than mangling it.
            cut = remaining.find(" ", max_chars)
            if cut <= 0:
                break
        piece = remaining[:cut].strip()
        if not piece:
            break
        pieces.append((piece, PAUSE_COMMA if piece[-1] in CLOSE_PUNCT else 0))
        remaining = remaining[cut:].strip()

    if remaining:
        pieces.append((remaining, pause))
    return pieces or [(segment, pause)]


def split_sentences(text: str, max_chars: int = MAX_SENTENCE) -> list[tuple[str, int]]:
    """Split a passage into ``(sentence, tail_pause_ms)`` pairs.

    Boundaries are identical to the extension's old chunker (after ``.!?…``,
    after ``,;:—–``, and at newlines) but the punctuation stays inside the
    emitted text, so the model can still use it for intonation. Long sentences
    are soft-split at spaces to keep each frame small; the punctuation of the
    final piece carries the full pause.
    """
    normalized = normalize_text(text)
    if not normalized:
        return []

    segments: list[tuple[str, int]] = []
    start = 0
    for match in _SENTENCE_BOUNDARY.finditer(normalized):
        segment = normalized[start:match.start()].strip()
        if segment:
            segments.append((segment, _pause_for(normalized, match)))
        start = match.end()
    tail = normalized[start:].strip()
    if tail:
        segments.append((tail, 0))

    result: list[tuple[str, int]] = []
    for segment, pause in segments:
        result.extend(_soft_split(segment, pause, max_chars))
    return result


def tail_pause_ms(text: str) -> int:
    """Pause implied by the last meaningful character of `text` (test/doc helper)."""
    value = str(text or "").rstrip()
    if value.endswith("\n"):
        return PAUSE_NEWLINE
    if not value:
        return 0
    if value[-1] in STOP_PUNCT:
        return PAUSE_STOP
    if value[-1] in CLOSE_PUNCT:
        return PAUSE_COMMA
    return 0


def b64_len(raw: bytes) -> int:
    """Length of the base64 encoding of `raw` without encoding it."""
    return 4 * ((len(raw) + 2) // 3)


# ---------------------------------------------------------------------------
# Engine
# ---------------------------------------------------------------------------


class TtsEngine:
    """Lazy wrapper around ``vieneu`` with an LRU sentence cache."""

    def __init__(self, model_root: str | None = None, voices_file: str | None = None, threads: int = 4):
        # Explicit argument > environment > values baked into launcher.cmd.
        defaults = launcher_defaults()
        self.model_root = model_root or os.environ.get("READALOUD_MODEL") or defaults.get("READALOUD_MODEL", "")
        self.voices_file = voices_file or os.environ.get("READALOUD_VOICES") or defaults.get("READALOUD_VOICES", "")
        self.threads = max(1, int(threads or 4))

        self._load_lock = threading.Lock()
        self._infer_lock = threading.Lock()  # ONNX sessions are not re-entrant
        self._tts = None
        self._loading = False
        self._last_error: str | None = None
        self.last_voice = DEFAULT_VOICE
        self.loaded_at: float | None = None

        self._cache: "OrderedDict[tuple[str, str], object]" = OrderedDict()
        self._cache_bytes = 0

    # -- state ------------------------------------------------------------

    @property
    def loaded(self) -> bool:
        return self._tts is not None

    @property
    def loading(self) -> bool:
        return self._loading

    @property
    def last_error(self) -> str | None:
        return self._last_error

    # -- configuration ----------------------------------------------------

    def _check_license(self) -> None:
        """Honour an explicit non-commercial refusal; never bypass the model's terms."""
        flag = os.environ.get("ALLOW_NONCOMMERCIAL")
        if flag is not None and flag.strip().lower() in ("0", "false", "no", "off"):
            raise EngineError(
                "LICENSE_REFUSED",
                "Model VieNeu yêu cầu cấp phép phi thương mại nhưng đã bị tắt "
                "(ALLOW_NONCOMMERCIAL=0). Bỏ biến môi trường này nếu bạn có quyền dùng model.",
            )

    def _resolve(self, pattern: str, what: str) -> str:
        if not self.model_root or not os.path.isdir(self.model_root):
            raise EngineError(
                "MODEL_MISSING",
                f"Không thấy thư mục model VieNeu: {self.model_root or '(chưa đặt READALOUD_MODEL)'}",
            )
        hits = [p for p in glob.glob(os.path.join(self.model_root, pattern)) if os.path.isdir(p)]
        if not hits:
            raise EngineError(
                "MODEL_MISSING",
                f"Không thấy {what} trong {os.path.join(self.model_root, pattern)}",
            )
        # Newest snapshot wins when more than one is cached.
        hits.sort(key=lambda p: os.path.getmtime(p), reverse=True)
        return hits[0]

    def onnx_dir(self) -> str:
        return self._resolve(_BACKBONE_GLOB, "backbone ONNX (onnx_update)")

    def codec_dir(self) -> str:
        return self._resolve(_CODEC_GLOB, "MOSS audio tokenizer (codec)")

    def _prepare_env(self) -> None:
        """Point huggingface_hub at the local snapshot cache; forbid network access."""
        for name, value in launcher_defaults().items():
            if name.startswith(("HF_", "TRANSFORMERS_")) and value:
                os.environ.setdefault(name, value)
        hub = os.path.join(self.model_root, "hub")
        if os.path.isdir(hub) and not os.environ.get("HF_HOME"):
            os.environ["HF_HOME"] = self.model_root
        os.environ.setdefault("HF_HUB_OFFLINE", "1")
        os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
        os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
        os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

    # -- model ------------------------------------------------------------

    def load(self):
        """Load the model once. Raises :class:`EngineError` on any failure."""
        # The lock is held for the whole load, so a second caller waits here and
        # then finds `_tts` set; `_loading` is only the `status` flag reported
        # while this thread is inside Vieneu().
        with self._load_lock:
            if self._tts is not None:
                return self._tts
            self._loading = True
            started = time.time()
            try:
                self._check_license()
                onnx_dir = self.onnx_dir()
                codec_dir = self.codec_dir()
                backbone = os.path.dirname(onnx_dir)
                self._prepare_env()
                _log(f"model load start onnx_dir={onnx_dir} codec_dir={codec_dir} threads={self.threads}")
                from vieneu import Vieneu

                tts = Vieneu(
                    mode="v3turbo",
                    backend="onnx",
                    onnx_dir=onnx_dir,
                    codec_dir=codec_dir,
                    backbone_repo=backbone,
                    threads=self.threads,
                )
                self._tts = tts
                self.loaded_at = time.time()
                _log(f"model load ok in {time.time() - started:.2f}s sr={tts.sample_rate}")
                return tts
            except EngineError as error:
                self._last_error = error.message
                _log(f"model load failed code={error.code}")
                raise
            except Exception as error:  # noqa: BLE001 - surface as a protocol error
                self._last_error = str(error)
                _log(f"model load failed: {type(error).__name__}: {error}")
                raise EngineError(
                    "MODEL_MISSING",
                    f"Không nạp được model VieNeu: {error}",
                ) from error
            finally:
                self._loading = False

    # -- voices -----------------------------------------------------------

    def _read_voice_names(self) -> list[str]:
        if not self.voices_file or not os.path.isfile(self.voices_file):
            raise EngineError(
                "VOICES_MISSING",
                f"Không thấy danh sách giọng: {self.voices_file or '(chưa đặt READALOUD_VOICES)'}",
            )
        try:
            with open(self.voices_file, "r", encoding="utf-8-sig") as handle:
                data = json.load(handle)
        except (OSError, ValueError) as error:
            raise EngineError("VOICES_MISSING", f"Không đọc được danh sách giọng: {error}") from error

        names: list[str] = []
        if isinstance(data, dict):
            raw = data.get("voices")
            if isinstance(raw, list):
                for item in raw:
                    if isinstance(item, str):
                        names.append(item)
                    elif isinstance(item, dict) and isinstance(item.get("id"), str):
                        names.append(item["id"])
            elif isinstance(raw, dict):
                names.extend(str(key) for key in raw)
        elif isinstance(data, list):
            names.extend(str(item) for item in data if isinstance(item, str))
        return [name.strip() for name in names if name and name.strip()]

    def _known_presets(self) -> tuple[set[str] | None, dict[str, str]]:
        """Voice ids the installed package really supports (None when unknown)."""
        presets = getattr(self._tts, "_preset_voices", None)
        if isinstance(presets, dict) and presets:
            labels = {}
            for name, meta in presets.items():
                description = ""
                if isinstance(meta, dict):
                    description = str(meta.get("description") or "")
                labels[name] = f"{name} — {description}" if description else name
            return set(presets), labels

        # Not loaded yet: read the shipped preset file straight from the package
        # so list_voices stays cheap (no 400 MB model load for a popup).
        try:
            import vieneu  # light: only the factory is imported at module level

            path = Path(vieneu.__file__).parent / "assets" / "voices_v3_turbo.json"
            data = json.loads(path.read_text(encoding="utf-8"))
            presets = data.get("presets") or {}
            labels = {}
            for name, meta in presets.items():
                description = str((meta or {}).get("description") or "")
                labels[name] = f"{name} — {description}" if description else name
            return set(presets), labels
        except Exception as error:  # noqa: BLE001 - optional refinement only
            _log(f"preset list unavailable: {type(error).__name__}")
            return None, {}

    def voices(self) -> list[dict]:
        """The user's 25 voices, ordered by ``voices.json`` and filtered by the package."""
        names = self._read_voice_names()
        known, _labels = self._known_presets()

        result: list[dict] = []
        seen = set()
        for name in names:
            if known is not None and name not in known:
                continue
            if name in seen:
                continue
            seen.add(name)
            result.append({"id": name, "label": name, "default": name == DEFAULT_VOICE, "offline": True})

        if not result:
            raise EngineError(
                "VOICES_MISSING",
                "Không giọng nào trong voices.json khớp với bộ giọng của model VieNeu đã cài.",
            )
        if not any(voice["default"] for voice in result):
            result[0]["default"] = True
        return result

    def voice_ids(self) -> set[str]:
        try:
            return {voice["id"] for voice in self.voices()}
        except EngineError:
            return set()

    # -- synthesis --------------------------------------------------------

    def _cache_get(self, key: tuple[str, str]):
        value = self._cache.get(key)
        if value is not None:
            self._cache.move_to_end(key)
        return value

    def _cache_put(self, key: tuple[str, str], pcm) -> None:
        previous = self._cache.pop(key, None)
        if previous is not None:
            self._cache_bytes -= int(getattr(previous, "nbytes", 0))
        self._cache[key] = pcm
        self._cache_bytes += int(getattr(pcm, "nbytes", 0))
        while len(self._cache) > CACHE_ITEMS or self._cache_bytes > CACHE_BYTES:
            _, dropped = self._cache.popitem(last=False)
            self._cache_bytes -= int(getattr(dropped, "nbytes", 0))

    def _pcm(self, text: str, voice_id: str):
        key = (voice_id, text)
        cached = self._cache_get(key)
        if cached is not None:
            return cached

        tts = self.load()
        started = time.time()
        with self._infer_lock:
            audio = tts.infer(
                text,
                voice=voice_id,
                max_chars=max(1, len(text)),
                apply_watermark=False,
            )
        try:
            import numpy as np

            pcm = np.asarray(audio, dtype="float32").reshape(-1)
        except Exception:  # pragma: no cover - numpy is a vieneu dependency
            pcm = audio

        self._cache_put(key, pcm)
        _log(
            "synth ok voice=%s chars=%d audio_s=%.2f took=%.2fs"
            % (voice_id, len(text), len(pcm) / SAMPLE_RATE, time.time() - started)
        )
        return pcm

    def wav_bytes(self, text: str, voice_id: str, pause_ms: int = 0) -> bytes:
        """WAV (PCM 16-bit mono 48 kHz) for `text`, padded with `pause_ms` of silence."""
        import numpy as np
        import soundfile as sf

        pcm = self._pcm(text, voice_id)
        if pause_ms > 0:
            silence = np.zeros(int(SAMPLE_RATE * pause_ms / 1000), dtype=pcm.dtype)
            pcm = np.concatenate([pcm, silence])

        buffer = io.BytesIO()
        sf.write(buffer, pcm, SAMPLE_RATE, format="WAV", subtype="PCM_16")
        return buffer.getvalue()

    def frames(self, text: str, voice_id: str):
        """Yield WAV frames for a whole request, one per sentence (size-guarded)."""
        for sentence, pause in split_sentences(text):
            yield from self.sentence_frames(sentence, pause, voice_id)

    def sentence_frames(self, sentence: str, pause: int, voice_id: str):
        wav = self.wav_bytes(sentence, voice_id, pause)
        if b64_len(wav) <= FRAME_SAFE_B64:
            yield wav
            return

        cut = sentence.rfind(" ", 0, len(sentence) // 2 + 1)
        if cut <= 0:
            cut = sentence.find(" ", len(sentence) // 2)
        if cut <= 0:
            # A single unbroken word: nothing to split inside a word boundary.
            _log(f"frame too large and unsplittable chars={len(sentence)} bytes={len(wav)}")
            yield wav
            return

        _log(f"frame split chars={len(sentence)} bytes={len(wav)}")
        yield from self.sentence_frames(sentence[:cut].strip(), 0, voice_id)
        yield from self.sentence_frames(sentence[cut:].strip(), pause, voice_id)

    def note_error(self, message: str | None) -> None:
        """Record the last load/synthesis error for `status` (never the text)."""
        self._last_error = message

    def status(self) -> dict:
        return {
            "model": DEFAULT_MODEL,
            "sample_rate": SAMPLE_RATE,
            "model_loaded": self.loaded,
            "model_loading": self.loading,
            "voice_id": self.last_voice,
            "last_error": self.last_error,
        }


def python_version() -> str:
    return "%d.%d.%d" % sys.version_info[:3]
