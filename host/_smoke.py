"""Standalone smoke test for the VieNeu stack used by the native host.

Run it with the *same* interpreter the launcher uses: the venv that satisfies
``host/requirements.txt`` (vieneu, onnxruntime, soundfile, librosa) - the one
``install.ps1`` detected, or ``-PythonPath`` / ``READALOUD_PY`` when overriding:

    set PYTHONUTF8=1
    python _smoke.py

(%READALOUD_PY% works too when the generated launcher already exported it.)
It loads the model once, synthesises one Vietnamese sentence with the default
voice and writes %TEMP%\\t2s_smoke.wav (48 kHz, 16-bit mono). It does not touch
the native messaging protocol - use the driver described in
docs/native-host-packaging.md to test the frames.

Exit codes: 0 = OK, 2 = model/voices missing, 3 = synthesis failed.
"""

from __future__ import annotations

import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from tts_engine import (  # noqa: E402
    DEFAULT_VOICE,
    EngineError,
    SAMPLE_RATE,
    TtsEngine,
    launcher_defaults,
    split_sentences,
)

# Paths come from the environment, or from launcher.cmd next to this file, so a
# plain `python _smoke.py` works without exporting READALOUD_* first.
for _name, _value in launcher_defaults().items():
    if _value:
        os.environ.setdefault(_name, _value)

TEXT = "Xin chào, đây là bài kiểm tra. Bạn có nghe rõ không?"


def main() -> int:
    engine = TtsEngine()
    print(f"model root : {engine.model_root}")
    print(f"voices file: {engine.voices_file}")

    try:
        voices = engine.voices()
    except EngineError as error:
        print(f"[{error.code}] {error.message}")
        return 2
    print(f"voices     : {len(voices)} (default {next((v['id'] for v in voices if v['default']), '?')})")

    started = time.time()
    try:
        engine.load()
    except EngineError as error:
        print(f"[{error.code}] {error.message}")
        return 2
    print(f"cold load  : {time.time() - started:.2f}s")

    for sentence, pause in split_sentences(TEXT):
        print(f"  sentence ({len(sentence)} chars, pause {pause} ms): {sentence}")

    started = time.time()
    try:
        first = next(iter(engine.sentence_frames(split_sentences(TEXT)[0][0], split_sentences(TEXT)[0][1], DEFAULT_VOICE)))
    except EngineError as error:
        print(f"[{error.code}] {error.message}")
        return 3
    first_frame = time.time() - started

    path = os.path.join(os.environ.get("TEMP", "."), "t2s_smoke.wav")
    with open(path, "wb") as handle:
        handle.write(first)

    print(f"first frame: {first_frame:.2f}s -> {path} ({len(first):,} bytes)")
    print(f"sample rate: {SAMPLE_RATE} Hz (host reports 48000)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
