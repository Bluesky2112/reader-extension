"""Read Aloud Lite - native messaging host (VieNeu v3 Turbo).

Transport: 4-byte little-endian uint32 length + UTF-8 JSON, one message per
frame, in both directions. ``length == 0`` on stdin means EOF (the browser
closed the port) and the host exits immediately.

Threading model (this is what makes "bấm là đọc" work):

* the **main thread** only reads frames and answers cheap requests, so ``stop``
  and ``ping`` reply in well under a millisecond even while audio is being
  synthesised;
* one **worker thread** owns the single in-flight synthesis slot and writes the
  audio frames; it also performs the (lazily) guarded model load *before* the
  job, so the 120 s load deadline never covers synthesis itself;
* a **watchdog thread** enforces the 120 s per-sentence deadline and exits the
  process when it has been orphaned (parent pid changed).

Only the worker touches the model. A new ``speak`` cancels the previous one;
nothing is queued (there is no backlog to grow stale).

Additive cache protocol (TEXT2SPEAK-18): ``cache_stats`` and ``clear_cache``
are answered on the reader thread from the engine's disk PCM cache and never
touch the model or the current read. Within one multi-sentence ``speak`` job a
daemon producer thread (:class:`SentencePrefetcher`) synthesises sentence k+1
while the frames of sentence k are still being sent/played; the worker thread
still emits every frame in order and only for the active, non-cancelled job.

stdout is the protocol: nothing else may ever write to it.
"""

from __future__ import annotations

import json
import msvcrt
import os
import queue
import struct
import sys
import threading
import time
import traceback

PROTOCOL = 1

MAX_INBOUND = 256 * 1024  # soft cap for browser -> host frames
MAX_OUTBOUND = 900_000  # hard cap for host -> browser frames (Chrome allows 1 MB)
# MAX_TEXT is imported from tts_engine (below) rather than re-declared: the cap
# belongs to the engine that enforces it, and a second literal could drift.
SENTENCE_TIMEOUT_S = 120.0
LOAD_GUARD_S = 120.0
ORPHAN_CHECK_S = 2.0

SUPPORTED_TYPES = ("ping", "list_voices", "status", "warm", "speak", "stop", "cache_stats", "clear_cache")

PREFETCH_MAX_FRAMES = 4


# Import after the sys.path is known: the launcher runs this file directly.
from tts_engine import (  # noqa: E402
    DEFAULT_MODEL,
    DEFAULT_VOICE,
    HOST_BUILD,
    HOST_VERSION,
    MAX_TEXT,
    EngineError,
    SAMPLE_RATE,
    TtsEngine,
    log,
    parse_options,
    python_version,
    split_sentences,
)


# ---------------------------------------------------------------------------
# Framing
# ---------------------------------------------------------------------------


def read_frame(stream):
    """Read one frame. Returns None on EOF. Raises ValueError on a bad frame."""
    head = stream.read(4)
    if not head:
        return None
    if len(head) < 4:
        raise ValueError("khung bị cắt (thiếu header)")
    (length,) = struct.unpack("<I", head)
    if length == 0:
        return None
    if length > MAX_INBOUND:
        raise ValueError(f"khung quá lớn ({length} byte)")
    payload = stream.read(length)
    if len(payload) < length:
        raise ValueError("khung bị cắt (thiếu payload)")
    return json.loads(payload.decode("utf-8"))


class Writer:
    """Serialised frame writer shared by the reader and the worker threads."""

    def __init__(self, stream):
        self._stream = stream
        self._lock = threading.Lock()

    def send(self, payload: dict) -> None:
        data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(data) > MAX_OUTBOUND:  # pragma: no cover - guarded by the engine
            log(f"drop oversized frame request_id={payload.get('request_id')} bytes={len(data)}")
            self.send(
                {
                    "ok": False,
                    "request_id": payload.get("request_id"),
                    "error": {"code": "SYNTH_FAILED", "message": "Đoạn âm thanh quá lớn để gửi."},
                }
            )
            return
        with self._lock:
            self._stream.write(struct.pack("<I", len(data)))
            self._stream.write(data)
            self._stream.flush()


def error_frame(request_id, code: str, message: str) -> dict:
    return {"ok": False, "request_id": request_id, "error": {"code": code, "message": message}}


# ---------------------------------------------------------------------------
# Jobs
# ---------------------------------------------------------------------------


class Job:
    """One ``speak`` request. `finished` makes late frames from a timed-out job impossible."""

    def __init__(self, request_id, text: str, voice_id: str, speed: float, options: dict | None = None):
        self.request_id = request_id
        self.text = text
        self.voice_id = voice_id
        self.speed = speed
        self.options = parse_options(options)
        self.cancelled = threading.Event()
        self.lock = threading.Lock()
        self.finished = False
        self.seq = 0
        self.cancel_reason: str | None = None
        self.created_at = time.time()
        self.first_frame_at: float | None = None

    def cancel(self, reason: str = "CANCELLED") -> None:
        if self.cancel_reason is None:
            self.cancel_reason = reason
        self.cancelled.set()


class SentencePrefetcher:
    """Producer/consumer lookahead for one multi-sentence speak job.

    A daemon producer thread synthesizes sentences in order and enqueues frames
    into a bounded queue, so synthesis of sentence k+1 begins as soon as the last
    frame of sentence k has been queued - before the consumer has finished
    sending it and before the browser has finished playing sentence k. Sentence
    0 is produced immediately with no pre-work so first-frame latency is
    unchanged. All frames are still emitted only for the active non-cancelled
    job.
    """

    def __init__(self, sentences, frames_for, should_stop, max_frames=PREFETCH_MAX_FRAMES):
        self._sentences = list(sentences)
        self._frames_for = frames_for
        self._should_stop = should_stop
        self._queue = queue.Queue(maxsize=max(1, int(max_frames)))
        self._stop = threading.Event()
        self._thread = None

    def start(self) -> None:
        self._thread = threading.Thread(target=self._produce, name="tts-prefetch", daemon=True)
        self._thread.start()

    def _put(self, item) -> bool:
        while not self._stop.is_set() and not self._should_stop():
            try:
                self._queue.put(item, timeout=0.05)
                return True
            except queue.Full:
                continue
        return False

    def _produce(self) -> None:
        try:
            last_index = len(self._sentences) - 1
            for index, (sentence, pause) in enumerate(self._sentences):
                if self._stop.is_set() or self._should_stop():
                    return
                frames = self._frames_for(index, sentence, pause)
                previous = None
                try:
                    for wav in frames:
                        if self._stop.is_set() or self._should_stop():
                            return
                        # Hold one frame back so the last frame of a sentence is
                        # marked final only on the very last sentence.
                        if previous is not None:
                            if not self._put(("frame", previous, False)):
                                return
                        previous = wav
                    if previous is not None:
                        if not self._put(("frame", previous, index == last_index)):
                            return
                finally:
                    close = getattr(frames, "close", None)
                    if callable(close):
                        close()
            self._put(("done", None, False))
        except BaseException as error:  # noqa: BLE001 - forwarded to the consumer
            if not (self._stop.is_set() or self._should_stop()):
                self._put(("error", error, False))

    def items(self):
        """Yield ``(wav, final)`` in order; raises a producer error as-is."""
        while True:
            if self._stop.is_set() or self._should_stop():
                return
            try:
                item = self._queue.get(timeout=0.05)
            except queue.Empty:
                continue
            kind = item[0]
            if kind == "done":
                return
            if kind == "error":
                raise item[1]
            yield item[1], item[2]

    def stop(self) -> None:
        """Stop the producer, drain queued frames and join the producer once."""
        self._stop.set()
        while True:
            try:
                self._queue.get_nowait()
            except queue.Empty:
                break
        thread = self._thread
        if thread is not None and thread is not threading.current_thread():
            thread.join()
            if self._thread is thread:
                self._thread = None


class Host:
    def __init__(self, writer: Writer, engine: TtsEngine | None = None):
        self.writer = writer
        self.engine = engine or TtsEngine()

        self._cv = threading.Condition()
        self._pending: Job | None = None
        self._current: Job | None = None
        self._warm_requested = False
        self._closed = False
        self._watchdog: threading.Timer | None = None
        self._load_guard: threading.Timer | None = None

    # -- lifecycle --------------------------------------------------------

    def start(self) -> None:
        thread = threading.Thread(target=self._worker, name="tts-worker", daemon=True)
        thread.start()
        threading.Thread(target=self._orphan_watchdog, name="tts-watchdog", daemon=True).start()

    def close(self) -> None:
        with self._cv:
            self._closed = True
            if self._current is not None:
                self._current.cancel("CANCELLED")
            self._pending = None
            self._cv.notify_all()
        self._disarm_timeout()

    # -- routing (reader thread) -----------------------------------------

    def handle(self, message: dict) -> None:
        request_id = message.get("request_id")
        kind = message.get("type")

        if kind == "ping":
            self.writer.send(
                {
                    "ok": True,
                    "request_id": request_id,
                    "type": "pong",
                    "protocol": PROTOCOL,
                    "host_version": HOST_VERSION,
                    "host_build": HOST_BUILD,
                    "python": python_version(),
                    "model": DEFAULT_MODEL,
                }
            )
            return

        if kind == "list_voices":
            try:
                voices = self.engine.voices()
                default = next((voice["id"] for voice in voices if voice["default"]), DEFAULT_VOICE)
                self.writer.send(
                    {
                        "ok": True,
                        "request_id": request_id,
                        "model": DEFAULT_MODEL,
                        "sample_rate": SAMPLE_RATE,
                        "default_voice": default,
                        "voices": voices,
                    }
                )
            except EngineError as error:
                self.writer.send(error_frame(request_id, error.code, error.message))
            return

        if kind == "status":
            with self._cv:
                in_flight = self._current.request_id if self._current is not None else None
                queue_depth = 1 if self._pending is not None else 0
            state = self.engine.status()
            self.writer.send(
                {
                    "ok": True,
                    "request_id": request_id,
                    "model_loaded": state["model_loaded"],
                    "model_loading": state["model_loading"],
                    "voice_id": state["voice_id"],
                    "queue_depth": queue_depth,
                    "in_flight": in_flight,
                    "sample_rate": state["sample_rate"],
                    "host_version": state.get("host_version", HOST_VERSION),
                    "host_build": state.get("host_build", HOST_BUILD),
                    "model": state.get("model", DEFAULT_MODEL),
                }
            )
            return

        if kind == "warm":
            # Never block the reply on a cold 400 MB load: the worker does it.
            with self._cv:
                self._warm_requested = True
                self._cv.notify_all()
            loaded = self.engine.loaded
            payload = {"ok": True, "request_id": request_id}
            if loaded:
                payload["model_loaded"] = True
            else:
                payload["model_loading"] = True
            self.writer.send(payload)
            return

        if kind == "speak":
            self._handle_speak(message, request_id)
            return

        if kind == "stop":
            self._cancel_current()
            self.writer.send({"ok": True, "request_id": request_id, "stopped": True})
            return

        if kind == "cache_stats":
            # Cache problems are non-fatal and never invent a new protocol error
            # code: an unexpected failure replies ok:true with zeroed values.
            try:
                stats = self.engine.cache_stats()
                payload = {
                    "ok": True,
                    "request_id": request_id,
                    "cache_bytes": stats["bytes"],
                    "cache_files": stats["files"],
                    "cache_max_bytes": stats["max_bytes"],
                    "cache_enabled": stats["enabled"],
                }
            except Exception as error:  # noqa: BLE001 - cache never breaks the host
                log(f"cache stats failed: {type(error).__name__}")
                payload = {
                    "ok": True,
                    "request_id": request_id,
                    "cache_bytes": 0,
                    "cache_files": 0,
                    "cache_max_bytes": 0,
                    "cache_enabled": False,
                }
            self.writer.send(payload)
            return

        if kind == "clear_cache":
            try:
                cleared = self.engine.clear_cache()
                payload = {
                    "ok": True,
                    "request_id": request_id,
                    "cleared_bytes": cleared["bytes"],
                    "cleared_files": cleared["files"],
                }
            except Exception as error:  # noqa: BLE001 - cache never breaks the host
                log(f"cache clear failed: {type(error).__name__}")
                payload = {
                    "ok": True,
                    "request_id": request_id,
                    "cleared_bytes": 0,
                    "cleared_files": 0,
                }
            self.writer.send(payload)
            return

        self.writer.send(
            error_frame(
                request_id,
                "UNKNOWN_TYPE",
                f"Loại yêu cầu không hỗ trợ: {kind!r}. Hợp lệ: {', '.join(SUPPORTED_TYPES)}.",
            )
        )

    def _handle_speak(self, message: dict, request_id) -> None:
        text = message.get("text")
        if not isinstance(text, str) or not text.strip():
            self.writer.send(error_frame(request_id, "BAD_REQUEST", "Thiếu nội dung cần đọc (text)."))
            return
        if len(text) > MAX_TEXT:
            self.writer.send(
                error_frame(
                    request_id,
                    "TOO_LONG",
                    f"Đoạn văn dài {len(text):,} ký tự, vượt giới hạn {MAX_TEXT:,} ký tự mỗi lần đọc.".replace(",", "."),
                )
            )
            return

        voice_id = message.get("voice_id")
        if not isinstance(voice_id, str) or not voice_id.strip():
            voice_id = DEFAULT_VOICE
        voice_id = voice_id.strip()

        known = self.engine.voice_ids()
        if known and voice_id not in known:
            log(f"unknown voice_id -> default voice={voice_id!r}")
            voice_id = DEFAULT_VOICE if DEFAULT_VOICE in known else sorted(known)[0]

        try:
            speed = float(message.get("speed") or 1.0)
        except (TypeError, ValueError):
            speed = 1.0

        # Optional pause/smooth options (TEXT2SPEAK-14); missing/invalid fields
        # keep the historical defaults. Parsed here so both Job and the log see
        # the clamped values.
        options = parse_options(message.get("options"))
        job = Job(request_id, text, voice_id, speed, options)
        log(
            f"speak request_id={request_id} chars={len(text)} voice={voice_id} speed={speed} "
            f"comma_ms={options['commaPauseMs']} sentence_ms={options['sentencePauseMs']} "
            f"newline_ms={options['newlinePauseMs']} smooth={int(options['smoothComma'])}"
        )

        with self._cv:
            if self._current is not None:
                self._current.cancel("SUPERSEDED")
            if self._pending is not None:
                self._pending.cancel("SUPERSEDED")
            self._pending = job
            self._cv.notify_all()

    def _cancel_current(self) -> None:
        with self._cv:
            cancelled = False
            if self._current is not None:
                self._current.cancel("CANCELLED")
                cancelled = True
            if self._pending is not None:
                self._pending.cancel("CANCELLED")
                self._pending = None
                cancelled = True
            self._cv.notify_all()
        self._disarm_timeout()
        if cancelled:
            log("stop requested")

    # -- worker -----------------------------------------------------------

    def _worker(self) -> None:
        while True:
            with self._cv:
                while self._pending is None and not self._warm_requested and not self._closed:
                    self._cv.wait(0.5)
                if self._closed:
                    return
                job = self._pending
                self._pending = None
                warm = self._warm_requested
                self._warm_requested = False
                self._current = job

            # Load the model here - outside _run() and under the load guard - so
            # the 120 s deadline measures the blocking load only. See
            # _load_model_guarded().
            load_error = None
            if not self.engine.loaded and (warm or (job is not None and not job.cancelled.is_set())):
                load_error = self._load_model_guarded("warm" if warm else "speak")

            if job is not None:
                if load_error is not None and not job.cancelled.is_set():
                    # The load already failed under the guard: report it for this
                    # request instead of letting _run() retry the same load.
                    log(f"job load failed request_id={job.request_id} code={load_error.code}")
                    self._finish(job, error_frame(job.request_id, load_error.code, load_error.message))
                else:
                    try:
                        self._run(job)
                    except Exception as error:  # noqa: BLE001 - worker must survive
                        log(f"job crashed request_id={job.request_id}: {type(error).__name__}")
                        traceback.print_exc(file=sys.stderr)
                        self._finish(job, error_frame(job.request_id, "SYNTH_FAILED", "Lỗi không mong đợi khi tổng hợp giọng đọc."))
                    finally:
                        # Nothing arms the load guard around synthesis any more;
                        # the unconditional disarm stays as a safety net so a
                        # future caller cannot leave a stale 120 s killer behind.
                        self._disarm_load_guard()
            with self._cv:
                if self._current is job:
                    self._current = None

    def _run(self, job: Job) -> None:
        if job.cancelled.is_set():
            self._finish(job, error_frame(job.request_id, "CANCELLED", "Đã dừng theo yêu cầu."))
            return

        self.engine.last_voice = job.voice_id
        started = time.time()
        frames = 0
        sentences = split_sentences(job.text, job.options)
        if not sentences:
            self._finish(job, {"ok": True, "request_id": job.request_id, "done": True})
            return

        # Lookahead: the producer synthesises sentence k+1 while this thread is
        # still sending the frames of sentence k. Every frame is still emitted
        # in order and only for this active, non-cancelled job.
        prefetcher = SentencePrefetcher(
            sentences,
            lambda index, sentence, pause: self._guarded_frames(job, sentence, pause),
            lambda: job.cancelled.is_set() or job.finished,
        )
        prefetcher.start()
        try:
            for wav, final in prefetcher.items():
                if job.cancelled.is_set() or job.finished:
                    self._after_cancel(job)
                    return
                if not self._send_audio(job, wav, final=final):
                    return
                frames += 1
        except EngineError as error:
            self._disarm_timeout()
            log(f"job error request_id={job.request_id} code={error.code}")
            self._finish(job, error_frame(job.request_id, error.code, error.message))
            return
        except Exception as error:  # noqa: BLE001
            self._disarm_timeout()
            log(f"job failed request_id={job.request_id}: {type(error).__name__}: {error}")
            self._finish(
                job,
                error_frame(job.request_id, "SYNTH_FAILED", f"Không tổng hợp được câu: {error}"),
            )
            return
        finally:
            # Join the producer before leaving the job: no lingering producer may
            # touch the shared watchdog or the engine for a later job.
            prefetcher.stop()

        if job.cancelled.is_set() or job.finished:
            self._after_cancel(job)
            return

        log(
            "speak done request_id=%s frames=%d took=%.2fs first_frame=%.2fs"
            % (
                job.request_id,
                frames,
                time.time() - started,
                (job.first_frame_at - started) if job.first_frame_at else -1.0,
            )
        )
        self._finish(job, {"ok": True, "request_id": job.request_id, "done": True})

    def _guarded_frames(self, job: Job, sentence: str, pause: int):
        """Yield one sentence's WAVs, arming the deadline around each blocking step.

        ``sentence_frames`` is a generator and the wedge risk is inside
        ``infer()`` - i.e. inside ``next()`` - so the timer is armed only while a
        frame is being produced and disarmed while it is written out. That covers
        *every* sentence (the old code only timed the last one), keeps the timer
        off the ``job.lock``-holding ``_send_audio()`` path, and gives each frame
        of a size-split sentence its own budget instead of one shared window.
        """
        frames = self.engine.sentence_frames(sentence, pause, job.voice_id)
        while True:
            self._arm_timeout(job)
            try:
                wav = next(frames)
            except StopIteration:
                return
            finally:
                self._disarm_timeout()
            yield wav

    def _after_cancel(self, job: Job) -> None:
        """Close out a cancelled job: CANCELLED for `stop`, silent when superseded."""
        self._disarm_timeout()
        if job.cancel_reason == "CANCELLED":
            self._finish(job, error_frame(job.request_id, "CANCELLED", "Đã dừng theo yêu cầu."))
        else:
            self._finish(job, None)

    def _send_audio(self, job: Job, wav: bytes, final: bool) -> bool:
        import base64

        payload = {
            "ok": True,
            "request_id": job.request_id,
            "seq": job.seq,
            "final": final,
            "sample_rate": SAMPLE_RATE,
            "duration_ms": int(round(len(wav) / 2 / SAMPLE_RATE * 1000)),
            "audio_b64": base64.b64encode(wav).decode("ascii"),
        }
        with job.lock:
            if job.finished:
                return False
            job.seq += 1
            if job.first_frame_at is None:
                job.first_frame_at = time.time()
            self.writer.send(payload)
        return True

    def _finish(self, job: Job, payload: dict | None) -> None:
        self._disarm_timeout()
        with job.lock:
            if job.finished:
                return
            job.finished = True
            if payload is not None:
                self.writer.send(payload)

    # -- watchdog ---------------------------------------------------------

    def _arm_timeout(self, job: Job) -> None:
        self._disarm_timeout()
        timer = threading.Timer(SENTENCE_TIMEOUT_S, self._on_timeout, args=(job,))
        timer.daemon = True
        self._watchdog = timer
        timer.start()

    def _disarm_timeout(self) -> None:
        timer = self._watchdog
        self._watchdog = None
        if timer is not None:
            timer.cancel()

    def _on_timeout(self, job: Job) -> None:
        log(f"timeout request_id={job.request_id}")
        job.cancel("TIMEOUT")
        self._finish(
            job,
            error_frame(
                job.request_id,
                "TIMEOUT",
                f"Tổng hợp quá {int(SENTENCE_TIMEOUT_S)} giây, đã huỷ. Thử lại với đoạn ngắn hơn.",
            ),
        )

    def _portable_exit(self, code: int) -> None:
        try:
            sys.stdout.buffer.flush()
        except Exception:  # noqa: BLE001
            pass
        os._exit(code)

    def _load_model_guarded(self, reason: str) -> EngineError | None:
        """Load the model with ``LOAD_GUARD_S`` covering the load and nothing else.

        Called by the worker *before* ``_run()``. This split matters: the guard
        used to wrap the whole job, so a cold ``speak`` measured the model load
        **plus every sentence** against one 120 s budget - at the 20 000-char cap
        (~222 sentences) a slower machine exited mid-read with a false
        "model load exceeded" log and a host-crash fallback in the browser.

        A genuinely wedged load still exits here at ``LOAD_GUARD_S``; a load that
        returns - successful or failed - disarms in ``finally`` and leaves a live
        host, and each later sentence is bounded by ``SENTENCE_TIMEOUT_S``.
        Returns the caught ``EngineError`` (None on success) so the caller can
        report it on the request that triggered the load.
        """
        self._arm_load_guard()
        started = time.time()
        try:
            log(f"{reason}: loading model in worker")
            self.engine.load()
            return None
        except EngineError as error:
            log(f"{reason}: model load failed code={error.code} after {time.time() - started:.2f}s")
            self.engine.note_error(error.message)
            return error
        except Exception as error:  # noqa: BLE001 - never kill the worker
            log(f"{reason}: model load crashed {type(error).__name__} after {time.time() - started:.2f}s")
            self.engine.note_error(str(error))
            return EngineError("MODEL_MISSING", f"Không nạp được model VieNeu: {error}")
        finally:
            self._disarm_load_guard()

    def _arm_load_guard(self) -> None:
        """A wedged model load cannot be undone in-process: exit and let the browser respawn."""
        if self.engine.loaded or self._load_guard is not None:
            return
        timer = threading.Timer(LOAD_GUARD_S, self._on_load_timeout)
        timer.daemon = True
        self._load_guard = timer
        timer.start()

    def _disarm_load_guard(self) -> None:
        # Cancel unconditionally, like _disarm_timeout(): the timer only covers the
        # blocking load call on this thread, so control returning means the guard is
        # done -- a failed load leaves a healthy model-less host that must not be
        # killed by a stale 120 s timer.
        timer = self._load_guard
        self._load_guard = None
        if timer is not None:
            timer.cancel()

    def _on_load_timeout(self) -> None:
        log(f"model load exceeded {int(LOAD_GUARD_S)}s -> exit so the browser spawns a fresh host")
        self._portable_exit(1)

    def _orphan_watchdog(self) -> None:
        """Exit when the browser that spawned us is gone (no orphan holding 600 MB)."""
        parent = os.getppid()
        while True:
            time.sleep(ORPHAN_CHECK_S)
            current = os.getppid()
            if current != parent:
                log(f"orphan detected ppid {parent} -> {current}, exiting")
                self.close()
                os._exit(0)


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def prewarm_imports() -> None:
    """Import the heavy native modules on the main thread, before any worker.

    Loading a native extension (``numpy/_core/_multiarray_umath.pyd``) for the
    first time from a *worker* thread wedged inside ``LoadLibrary`` on this
    machine (two runs, >2 min, no progress). Doing the first import here costs
    ~0.5 s once per host process and removes that whole failure mode; the model
    load itself still happens lazily in the worker, on request.
    """
    started = time.time()
    try:
        import numpy  # noqa: F401
        import soundfile  # noqa: F401
    except Exception as error:  # noqa: BLE001 - reported by the engine when used
        log(f"prewarm import failed: {type(error).__name__}: {error}")
        return
    try:
        import huggingface_hub  # noqa: F401
    except Exception:  # noqa: BLE001 - vieneu pulls it in anyway
        pass
    log(f"prewarm imports ok in {time.time() - started:.2f}s")


def main(argv: list[str]) -> int:
    # Windows text mode would translate \n -> \r\n and corrupt every frame.
    msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
    msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)

    writer = Writer(sys.stdout.buffer)
    prewarm_imports()
    host = Host(writer)
    host.start()
    log(f"host start pid={os.getpid()} protocol={PROTOCOL} version={HOST_VERSION}")

    stdin = sys.stdin.buffer
    while True:
        try:
            message = read_frame(stdin)
        except ValueError as error:
            # Bad JSON and a truncated/oversized frame are both `ValueError`
            # (`json.JSONDecodeError` is a subclass, so it lands here too).
            log(f"bad frame: {error}")
            writer.send(error_frame(None, "BAD_FRAME", f"Khung dữ liệu không hợp lệ: {error}"))
            host.close()
            return 1

        if message is None:
            log("stdin EOF -> exit")
            host.close()
            return 0
        if not isinstance(message, dict):
            writer.send(error_frame(None, "BAD_REQUEST", "Yêu cầu phải là một object JSON."))
            continue

        try:
            host.handle(message)
        except EngineError as error:
            writer.send(error_frame(message.get("request_id"), error.code, error.message))
        except Exception as error:  # noqa: BLE001 - the reader must never die
            log(f"handle crashed type={message.get('type')!r}: {type(error).__name__}: {error}")
            writer.send(
                error_frame(
                    message.get("request_id"),
                    "SYNTH_FAILED",
                    f"Host gặp lỗi khi xử lý yêu cầu: {error}",
                )
            )


if __name__ == "__main__":
    sys.exit(main(sys.argv))
