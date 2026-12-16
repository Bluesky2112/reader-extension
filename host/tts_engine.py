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
  sentence is padded with real silence (defaults: ``,;:—–`` 150 ms,
  ``.!?…`` 420 ms, newline 600 ms; overridable per ``speak`` via ``options``,
  clamped in :func:`parse_options`, including ``smoothComma`` merging short
  clauses) so the pause is audible across frame boundaries. Splitting a
  clause at ``,;:—–`` into its own model call is intentional: those are real
  punctuation pauses (the composition then adds no other pause). Chunking only
  happens at real punctuation/newlines, never at a character count: a long
  unpunctuated sentence is synthesised in one model call so its prosody stays
  continuous (splitting it at 90 chars made the voice stop and restart
  mid-sentence even though the text had no ``.`` or ``,``).
* **VieNeu's own chunker is disabled in practice** via :func:`infer_max_chars`:
  the library normalises numbers/dates/abbreviations and can expand a short
  segment several times; a tight ``max_chars`` made it split the normalised
  sentence again and insert ``.`` plus ~0.5 s silence where the original text
  had no punctuation. The host already split at real punctuation/newlines, so
  the internal budget is a wide safety net, not a length limit.
* **Frames must fit Chrome.** A host -> browser frame is capped at 1 MB, so a
  sentence whose WAV would exceed ``FRAME_SAFE_B64`` is split at a **sample**
  boundary into several WAV frames carrying consecutive slices of the same
  synthesised audio - never re-synthesised in halves (which also broke the
  sentence into two separate utterances).
* **Never** ``subprocess``/``os.system``: the model runs in-process.
"""

from __future__ import annotations

import glob
import io
import json
import math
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

# Host build identity reported in the `pong` and `status` frames (TEXT2SPEAK-17).
# The protocol stays 1: these fields are additive, and an old extension simply
# ignores them. Keep HOST_VERSION in sync with MIN_HOST_VERSION in
# lib/constants.js.
HOST_VERSION = "1.1.0"
HOST_BUILD = "2026-12-16"

# Hard protocol ceilings (see docs/native-host-packaging.md §3).
MAX_TEXT = 20_000
FRAME_SAFE_B64 = 800_000  # 4/3 * 600 kB of WAV: comfortably below Chrome's 1 MB
# Largest WAV we put in one frame (raw bytes), leaving room for the soundfile
# header and JSON metadata; 598 kB raw -> < 798 000 base64 chars.
_MAX_FRAME_WAV_BYTES = 598_000
_WAV_HEADER_ALLOWANCE = 256
# PCM16 mono: one sample is two bytes. A long sentence is sliced into frames of
# this many samples (consecutive audio, no re-synthesis).
_MAX_FRAME_SAMPLES = (_MAX_FRAME_WAV_BYTES - _WAV_HEADER_ALLOWANCE) // 2

# Tail silence per punctuation class, in milliseconds (historical defaults).
PAUSE_COMMA = 150
PAUSE_STOP = 420
PAUSE_NEWLINE = 600

# User-configurable SPEAK options (TEXT2SPEAK-14). Missing/invalid fields fall
# back to the historical defaults so an older extension keeps working.
PAUSE_COMMA_MIN, PAUSE_COMMA_MAX = 0, 400
PAUSE_STOP_MIN, PAUSE_STOP_MAX = 200, 800
PAUSE_NEWLINE_MIN, PAUSE_NEWLINE_MAX = 200, 1000
# smoothComma merges short clauses separated by , ; : — – into one model call
# while the combined text stays at or below this many characters.
SMOOTH_COMMA_MAX_CHARS = 160

OPTION_DEFAULTS = {
    "commaPauseMs": PAUSE_COMMA,
    "sentencePauseMs": PAUSE_STOP,
    "newlinePauseMs": PAUSE_NEWLINE,
    "smoothComma": False,
}

_PAUSE_BOUNDS = {
    "commaPauseMs": (PAUSE_COMMA_MIN, PAUSE_COMMA_MAX, PAUSE_COMMA),
    "sentencePauseMs": (PAUSE_STOP_MIN, PAUSE_STOP_MAX, PAUSE_STOP),
    "newlinePauseMs": (PAUSE_NEWLINE_MIN, PAUSE_NEWLINE_MAX, PAUSE_NEWLINE),
}

CACHE_ITEMS = 64
CACHE_BYTES = 128 * 1024 * 1024

CLOSE_PUNCT = ",;:\u2014\u2013"  # , ; : — –
STOP_PUNCT = ".!?\u2026"  # . ! ? …

# Internal VieNeu chunk budget. The library runs normalize_to_chunks_v3_with_gaps
# BEFORE synthesis; Vietnamese number/date/abbreviation expansion can make a
# short segment several times longer ("10/2025" -> "mười năm hai nghìn không
# trăm hai mươi lăm"). Too small a max_chars splits that normalized sentence
# again and inserts "." + ~0.5 s gaps - the "pause where there was no
# punctuation" bug. The host already splits at real punctuation/newlines, so
# this is only a safety net and must stay far above the raw text length.
# (The previous 4x+64 heuristic was exceeded by dense date/number strings.)
INFER_MIN_MAX_CHARS = 2048
INFER_MAX_CHARS_MULTIPLIER = 20
INFER_MAX_CHARS_SLACK = 512


def infer_max_chars(text: str) -> int:
    """Wide internal chunk budget so VieNeu never re-chunks a host segment."""
    return max(
        INFER_MIN_MAX_CHARS,
        len(text) * INFER_MAX_CHARS_MULTIPLIER + INFER_MAX_CHARS_SLACK,
    )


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


def _clamp_pause(value, low: int, high: int, default: int) -> int:
    """Clamp a numeric pause to its range; invalid/boolean input falls back."""
    if isinstance(value, bool) or value is None:
        return default
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(number):
        return default
    return int(min(high, max(low, round(number))))


def parse_options(raw: dict | None = None) -> dict:
    """Validate/clamp a SPEAK ``options`` object, filling missing fields.

    Backward compatible: unknown fields are ignored and any missing/invalid
    field keeps the historical default.
    """
    source = raw if isinstance(raw, dict) else {}
    options: dict = {}
    for key, (low, high, default) in _PAUSE_BOUNDS.items():
        options[key] = _clamp_pause(source.get(key), low, high, default)
    smooth = source.get("smoothComma")
    options["smoothComma"] = smooth if isinstance(smooth, bool) else OPTION_DEFAULTS["smoothComma"]
    return options


def _boundary_kind(text: str, match: re.Match) -> str | None:
    """Classify the boundary `match` in `text`: newline / stop / close / None."""
    if "\n" in match.group(0):
        return "newline"
    index = match.start() - 1
    if index < 0:
        return None
    char = text[index]
    if char in STOP_PUNCT:
        return "stop"
    if char in CLOSE_PUNCT:
        return "close"
    return None


def _pause_for_kind(kind: str | None, options: dict) -> int:
    if kind == "newline":
        return options["newlinePauseMs"]
    if kind == "stop":
        return options["sentencePauseMs"]
    if kind == "close":
        return options["commaPauseMs"]
    return 0


def _pause_for(text: str, match: re.Match, options: dict | None = None) -> int:
    """Pause that the boundary `match` in `text` should produce."""
    return _pause_for_kind(_boundary_kind(text, match), parse_options(options))


def split_sentences(text: str, options: dict | None = None) -> list[tuple[str, int]]:
    """Split a passage into ``(sentence, tail_pause_ms)`` pairs.

    Boundaries are real punctuation only: after ``.!?…``, after ``,;:—–``, and
    at newlines. The punctuation stays inside the emitted text so the model can
    still use it for intonation. A clause boundary at ``,;:—–`` intentionally
    produces its own model call plus a comma pause by default: that is a real
    punctuation pause. A long sentence with no punctuation is kept whole -
    splitting it at a character limit (formerly 90 chars) made the model restart
    mid-sentence with no audible justification. The transport frame size limit
    is handled in :meth:`TtsEngine.sentence_frames` by slicing the generated
    PCM, not the text.

    ``options`` (see :func:`parse_options`) customises the pause lengths.
    With ``smoothComma=True``, consecutive short clauses separated only by
    ``,;:—–`` are merged into one segment (same model call, punctuation kept)
    while the combined text is at most ``SMOOTH_COMMA_MAX_CHARS``. Clauses are
    never merged across ``.!?…`` or newlines.
    """
    opts = parse_options(options)
    normalized = normalize_text(text)
    if not normalized:
        return []

    clauses: list[tuple[str, int, str | None]] = []
    start = 0
    for match in _SENTENCE_BOUNDARY.finditer(normalized):
        segment = normalized[start:match.start()].strip()
        if segment:
            kind = _boundary_kind(normalized, match)
            clauses.append((segment, _pause_for_kind(kind, opts), kind))
        start = match.end()
    tail = normalized[start:].strip()
    if tail:
        clauses.append((tail, 0, None))

    if not opts["smoothComma"]:
        return [(segment, pause) for segment, pause, _kind in clauses]

    merged: list[tuple[str, int]] = []
    current_text: str | None = None
    current_pause = 0
    current_kind: str | None = None
    for segment, pause, kind in clauses:
        if current_text is None:
            current_text, current_pause, current_kind = segment, pause, kind
            continue
        candidate = current_text + " " + segment
        if current_kind == "close" and len(candidate) <= SMOOTH_COMMA_MAX_CHARS:
            current_text = candidate
            current_pause = pause
            current_kind = kind
        else:
            merged.append((current_text, current_pause))
            current_text, current_pause, current_kind = segment, pause, kind
    if current_text is not None:
        merged.append((current_text, current_pause))
    return merged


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
        # The model's default max_new_frames (300 = 24 s) would truncate a long
        # unpunctuated sentence; scale it with the text (the library still binds
        # it by its own per-phoneme expectation cap). max_chars is a wide safety
        # net (infer_max_chars): VieNeu normalises digits/dates/abbreviations
        # before chunking and a tight budget made it re-split a segment with
        # inserted "."/silence even though the host saw no punctuation there.
        max_chars = infer_max_chars(text)
        max_new_frames = max(300, len(text) * 16 + 300)
        with self._infer_lock:
            audio = tts.infer(
                text,
                voice=voice_id,
                max_chars=max_chars,
                max_new_frames=max_new_frames,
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

    @staticmethod
    def _encode_wav(pcm) -> bytes:
        import io
        import soundfile as sf

        buffer = io.BytesIO()
        sf.write(buffer, pcm, SAMPLE_RATE, format="WAV", subtype="PCM_16")
        return buffer.getvalue()

    def _pcm_with_pause(self, text: str, voice_id: str, pause_ms: int = 0):
        pcm = self._pcm(text, voice_id)
        if pause_ms > 0:
            import numpy as np

            silence = np.zeros(int(SAMPLE_RATE * pause_ms / 1000), dtype=pcm.dtype)
            pcm = np.concatenate([pcm, silence])
        return pcm

    def wav_bytes(self, text: str, voice_id: str, pause_ms: int = 0) -> bytes:
        """WAV (PCM 16-bit mono 48 kHz) for `text`, padded with `pause_ms` of silence."""
        return self._encode_wav(self._pcm_with_pause(text, voice_id, pause_ms))

    def frames(self, text: str, voice_id: str, options: dict | None = None):
        """Yield WAV frames for a whole request, one per sentence (size-guarded)."""
        for sentence, pause in split_sentences(text, options):
            yield from self.sentence_frames(sentence, pause, voice_id)

    def sentence_frames(self, sentence: str, pause: int, voice_id: str):
        """Yield WAV frames for one whole sentence.

        The sentence is synthesised once (continuous prosody) and its PCM is
        sliced into transport frames that fit the protocol cap. The tail pause
        is appended to the last slice. Slices are consecutive samples of the
        same audio - never separate synthesis calls.
        """
        pcm = self._pcm_with_pause(sentence, voice_id, pause)
        total = len(pcm)
        if total == 0:
            return
        step = max(1, _MAX_FRAME_SAMPLES)
        if total <= step:
            yield self._encode_wav(pcm)
            return
        # Split into balanced slices so the last frame carries the tail pause
        # and no frame is needlessly tiny.
        count = (total + step - 1) // step
        chunk = (total + count - 1) // count
        _log(f"frame split chars={len(sentence)} frames={count} pcm_bytes={total * 2}")
        for start in range(0, total, chunk):
            yield self._encode_wav(pcm[start : start + chunk])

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
            "host_version": HOST_VERSION,
            "host_build": HOST_BUILD,
        }


def python_version() -> str:
    return "%d.%d.%d" % sys.version_info[:3]
